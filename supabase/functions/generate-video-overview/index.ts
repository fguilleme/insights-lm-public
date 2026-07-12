import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const allowedStyles = new Set([
  'realistic',
  'manga',
  'illustration',
  'bd_franco_belge',
  'comics',
  'noir',
  'watercolor',
  'minimal',
  'custom',
])

const allowedAspects = new Set(['landscape', 'portrait'])
const allowedIntervals = new Set([10, 20, 30])
const allowedImageSteps = new Set([20, 32, 40])
const allowedImageProviders = new Set(['auto', 'lens', 'local', 'fal'])
const allowedFalImageModels = new Set(['flux-dev', 'gpt-image', 'grok-imagine', 'nano-banana'])
const allowedSlideAnimationModes = new Set(['still', 'loop_i2v'])

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Missing authorization header' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? ''
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

    const supabaseAuth = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    })
    const { data: { user }, error: userError } = await supabaseAuth.auth.getUser()
    if (userError || !user) {
      console.error('Auth error:', userError)
      return new Response(JSON.stringify({ error: 'Unauthorized - invalid or expired token' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const body = await req.json()
    const notebookId = body.notebookId
    const style = allowedStyles.has(body.style) ? body.style : 'illustration'
    const customStylePrompt = typeof body.customStylePrompt === 'string' ? body.customStylePrompt.trim().slice(0, 300) : ''
    const serviceStyle = style === 'custom' && customStylePrompt ? `custom:${customStylePrompt}` : style
    const aspect = allowedAspects.has(body.aspect) ? body.aspect : 'landscape'
    const parsedInterval = Number(body.intervalSeconds)
    const intervalSeconds = allowedIntervals.has(parsedInterval) ? parsedInterval : 30
    const parsedImageSteps = Number(body.imageSteps)
    const imageSteps = allowedImageSteps.has(parsedImageSteps) ? parsedImageSteps : 32
    const imageProvider = allowedImageProviders.has(body.imageProvider) ? body.imageProvider : 'local'
    const imageModel = allowedFalImageModels.has(body.imageModel) ? body.imageModel : 'gpt-image'
    const slideAnimationMode = allowedSlideAnimationModes.has(body.slideAnimationMode) ? body.slideAnimationMode : 'still'
    const audioSource = body.audioSource === 'upload' ? 'upload' : 'generated'
    const importedAudioPath = typeof body.audioPath === 'string' ? body.audioPath : ''
    const sourceAudioHistoryId = typeof body.audioHistoryId === 'string' ? body.audioHistoryId : ''

    if (!notebookId) {
      return new Response(JSON.stringify({ error: 'Notebook ID is required' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (audioSource === 'upload' && !importedAudioPath.startsWith(`${notebookId}/imported-video-audio/`)) {
      return new Response(JSON.stringify({ error: 'Invalid imported audio path' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey)

    const { data: notebook, error: notebookError } = await supabase
      .from('notebooks')
      .select('id, user_id, title, description, audio_overview_url')
      .eq('id', notebookId)
      .single()

    if (notebookError || !notebook) {
      return new Response(JSON.stringify({ error: 'Notebook not found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    if (notebook.user_id !== user.id) {
      return new Response(JSON.stringify({ error: 'Forbidden - you do not own this notebook' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    await supabase
      .from('notebooks')
      .update({
        video_overview_generation_status: 'generating',
        video_overview_style: style,
        video_overview_custom_style: style === 'custom' ? customStylePrompt : null,
        video_overview_aspect: aspect,
        video_overview_interval_seconds: intervalSeconds,
      })
      .eq('id', notebookId)

    const videoServiceUrl = Deno.env.get('VIDEO_GENERATION_SERVICE_URL') || 'http://192.168.1.36:15005/v1/video/illustrated'

    EdgeRuntime.waitUntil((async () => {
      try {
        // Fetch source text for richer LLM image prompts
        const { data: sources, error: sourcesError } = await supabase
          .from('sources')
          .select('title, content, summary')
          .eq('notebook_id', notebookId)
          .eq('processing_status', 'completed')
          .order('created_at', { ascending: true })

        if (sourcesError) {
          throw sourcesError
        }

        const sourceText = (sources || [])
          .map((source: any) => `${source.title || ''}\n${source.summary || ''}\n${source.content || ''}`)
          .join('\n\n')
          .slice(0, 18000)

        console.log('Starting illustrated video generation:', {
          notebookId,
          style: serviceStyle,
          custom_style_prompt: customStylePrompt,
          aspect,
          intervalSeconds,
          imageSteps,
          imageProvider,
          imageModel,
          slideAnimationMode,
          audioSource,
          importedAudioPath,
          sourceChars: sourceText.length,
        })

        // Fire-and-forget to the video service.
        // The service generates images, assembles the MP4, uploads to Supabase Storage,
        // and updates the notebook status + signed URL itself.
        const response = await fetch(videoServiceUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            notebook_id: notebookId,
            title: notebook.title || 'Résumé illustré',
            audio_url: '',
            source_text: sourceText,
            style,
            aspect,
            interval_seconds: intervalSeconds,
            image_steps: imageSteps,
            image_provider: imageProvider,
            image_model: imageModel,
            slide_animation_mode: slideAnimationMode,
            audio_source: audioSource,
            audio_path: audioSource === 'upload' ? importedAudioPath : '',
            audio_history_id: sourceAudioHistoryId,
          }),
        })

        if (!response.ok) {
          const errorText = await response.text()
          throw new Error(`Video service rejected: ${response.status} ${errorText}`)
        }

        console.log('Video service accepted request (202), generation in background')
      } catch (error: any) {
        console.error('Background video generation error:', error)
        await supabase
          .from('notebooks')
          .update({ video_overview_generation_status: 'failed' })
          .eq('id', notebookId)
      }
    })())

    return new Response(JSON.stringify({
      success: true,
      message: 'Illustrated video generation started',
      status: 'generating',
    }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (error: any) {
    console.error('Error in generate-video-overview:', error)
    return new Response(JSON.stringify({ error: error?.message || 'Failed to start video generation' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
