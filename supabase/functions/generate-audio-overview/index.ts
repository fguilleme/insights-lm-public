
import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // ============ AUTHORIZATION CHECK ============
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: 'Missing authorization header' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!

    // Verify user identity using their JWT
    const supabaseAuth = createClient(
      supabaseUrl,
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: authHeader } } }
    )

    const { data: { user }, error: userError } = await supabaseAuth.auth.getUser()
    if (userError || !user) {
      console.error('Auth error:', userError)
      return new Response(
        JSON.stringify({ error: 'Unauthorized - invalid or expired token' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    console.log('Authenticated user:', user.id)
    // ============ END AUTHORIZATION CHECK ============

    const { notebookId, voice, durationMinutes, speakerMode, podcastType, speaker1Voice, speaker2Voice, textModel, voiceClone } = await req.json()
    const allowedVoices = new Set(['serena', 'vivian', 'uncle_fu', 'ryan', 'aiden', 'ono_anna', 'sohee', 'eric', 'dylan'])
    const selectedPodcastType = ['narration', 'conversation', 'interview'].includes(String(podcastType))
      ? String(podcastType)
      : speakerMode === 'two'
        ? 'conversation'
        : 'narration'
    const selectedSpeakerMode = selectedPodcastType === 'narration' ? 'one' : 'two'
    const pickVoice = (candidate: unknown, fallback: string) => {
      if (typeof candidate !== 'string') return fallback
      if (candidate.startsWith('clone:')) return candidate
      return allowedVoices.has(candidate) ? candidate : fallback
    }
    const selectedVoice1 = pickVoice(speaker1Voice || voice, 'vivian')
    const selectedVoice2 = pickVoice(speaker2Voice, selectedVoice1 === 'serena' ? 'vivian' : 'serena')
    let selectedVoiceClone = voiceClone && typeof voiceClone === 'object' && ['f5-tts', 'xtts-v2'].includes(voiceClone.engine) && typeof voiceClone.samplePath === 'string'
      ? {
          engine: 'xtts-v2',
          name: typeof voiceClone.name === 'string' ? voiceClone.name.slice(0, 80) : 'Voix clonée',
          sample_path: voiceClone.samplePath,
        }
      : null
    const allowedDurations = new Set([2, 5, 12])
    const parsedDuration = Number(durationMinutes)
    const selectedDurationMinutes = allowedDurations.has(parsedDuration) ? parsedDuration : 2
    const allowedTextModels = new Set([
      'qwythos:9b-q4',
      'qwen3.6-uncensored-tools:latest',
      'qwen3:8b-q4_K_M',
      'gemma4-uncensored:latest',
      'brianmatzelle/qwen3-coder-heretic:30b',
    ])
    let selectedTextModel = typeof textModel === 'string' && allowedTextModels.has(textModel)
      ? textModel
      : 'qwen3:8b-q4_K_M'
    
    if (!notebookId) {
      return new Response(
        JSON.stringify({ error: 'Notebook ID is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const supabase = createClient(supabaseUrl, supabaseServiceKey)

    // Verify the user owns this notebook
    const { data: notebook, error: notebookError } = await supabase
      .from('notebooks')
      .select('id, user_id')
      .eq('id', notebookId)
      .single()

    if (notebookError || !notebook) {
      console.error('Notebook lookup error:', notebookError)
      return new Response(
        JSON.stringify({ error: 'Notebook not found' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (notebook.user_id !== user.id) {
      console.error('User does not own this notebook:', { userId: user.id, ownerId: notebook.user_id })
      return new Response(
        JSON.stringify({ error: 'Forbidden - you do not own this notebook' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const cloneVoice = [selectedVoice1, selectedVoice2].find((v) => typeof v === 'string' && v.startsWith('clone:'))
    if (!selectedVoiceClone && cloneVoice) {
      const cloneId = cloneVoice.slice('clone:'.length)
      const prefix = `${user.id}/voice-clones/${cloneId}`
      const { data: cloneFiles, error: cloneListError } = await supabase.storage
        .from('audio')
        .list(prefix, { limit: 20 })
      if (cloneListError) {
        console.error('Voice clone sample lookup failed:', cloneListError)
      }
      const sampleFile = (cloneFiles || []).find((file: any) => /^sample\.(wav|mp3|m4a|aac|ogg|flac)$/i.test(file?.name || ''))
      if (sampleFile) {
        selectedVoiceClone = {
          engine: 'xtts-v2',
          name: cloneId.slice(0, 80),
          sample_path: `${prefix}/${sampleFile.name}`,
        }
      }
    }

    if (selectedVoiceClone) {
      const clone1 = typeof selectedVoice1 === 'string' && selectedVoice1.startsWith('clone:')
      const clone2 = typeof selectedVoice2 === 'string' && selectedVoice2.startsWith('clone:')
      if (selectedSpeakerMode === 'two' && clone1 !== clone2) {
        return new Response(
          JSON.stringify({ error: 'Clone + voix fixe pas encore supporté : ça produit une seule voix. Choisis deux voix Qwen fixes, ou clone seul en narration.' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      selectedTextModel = 'qwen3:8b-q4_K_M'
    }

    const { data: sources, error: sourcesError } = await supabase
      .from('sources')
      .select('id, title, display_name, content, processing_status, created_at')
      .eq('notebook_id', notebookId)
      .order('created_at', { ascending: true })

    if (sourcesError) {
      console.error('Sources lookup error before audio generation:', sourcesError)
      return new Response(
        JSON.stringify({ error: 'Failed to fetch notebook sources' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const activeSources = (sources || []).filter((source: any) =>
      ['pending', 'uploading', 'processing'].includes(source?.processing_status)
    )
    if (activeSources.length > 0) {
      return new Response(
        JSON.stringify({
          error: `Sources still processing: ${activeSources.map((source: any) => source.display_name || source.title || source.id).join(', ')}`
        }),
        { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const completedSourcesWithContent = (sources || []).filter((source: any) =>
      source?.processing_status === 'completed' && String(source?.content || '').trim().length > 0
    )
    if (completedSourcesWithContent.length === 0) {
      return new Response(
        JSON.stringify({ error: 'No completed source content available for audio generation' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Update notebook status to indicate audio generation has started.
    // n8n writes the final audio_overview_url directly to notebooks, so keep
    // the selected voice/duration here for the DB trigger that creates history.
    const pendingAudioOverview = {
      voice: selectedVoice1,
      speaker_mode: selectedSpeakerMode,
      podcast_type: selectedPodcastType,
      speaker_1_voice: selectedVoice1,
      speaker_2_voice: selectedSpeakerMode === 'two' ? selectedVoice2 : selectedVoice1,
      tts_engine: selectedVoiceClone ? selectedVoiceClone.engine : 'qwen-tts',
      voice_clone_name: selectedVoiceClone?.name,
      voice_clone_sample_path: selectedVoiceClone?.sample_path,
      text_model: selectedTextModel,
      duration_minutes: selectedDurationMinutes,
      requested_at: new Date().toISOString(),
    }

    const { error: updateError } = await supabase
      .from('notebooks')
      .update({
        audio_overview_generation_status: 'generating',
        audio_overview_pending: pendingAudioOverview,
      } as any)
      .eq('id', notebookId)

    if (updateError) {
      console.error('Error updating notebook status:', updateError)
      throw updateError
    }

    // Get audio generation webhook URL and auth from secrets
    const audioGenerationWebhookUrl = Deno.env.get('AUDIO_GENERATION_WEBHOOK_URL')
    const webhookAuthHeader = Deno.env.get('NOTEBOOK_GENERATION_AUTH')

    if (!audioGenerationWebhookUrl || !webhookAuthHeader) {
      console.error('Missing audio generation webhook URL or auth')
      return new Response(
        JSON.stringify({ error: 'Audio generation service not configured' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    console.log('Starting audio overview generation for notebook:', notebookId, 'with podcast type:', selectedPodcastType, 'mode:', selectedSpeakerMode, 'voices:', selectedVoice1, selectedVoice2, 'text model:', selectedTextModel, 'and duration:', selectedDurationMinutes)

    // Start the background task without awaiting
    EdgeRuntime.waitUntil(
      (async () => {
        try {
          // Call the external audio generation webhook
          const audioResponse = await fetch(audioGenerationWebhookUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': webhookAuthHeader,
            },
            body: JSON.stringify({
              notebook_id: notebookId,
              voice: selectedVoice1,
              speaker_mode: selectedSpeakerMode,
              podcast_type: selectedPodcastType,
              speaker_1_voice: selectedVoice1,
              speaker_2_voice: selectedSpeakerMode === 'two' ? selectedVoice2 : selectedVoice1,
              speaker_1_label: selectedPodcastType === 'interview' ? 'Intervieweur' : selectedSpeakerMode === 'two' ? 'Locuteur 1' : 'Narrateur',
              speaker_2_label: selectedPodcastType === 'interview' ? 'Auteur invité' : 'Locuteur 2',
              tts_engine: selectedVoiceClone ? selectedVoiceClone.engine : 'qwen-tts',
              voice_clone_name: selectedVoiceClone?.name,
              voice_clone_sample_path: selectedVoiceClone?.sample_path,
              text_model: selectedTextModel,
              duration_minutes: selectedDurationMinutes,
              callback_url: `${supabaseUrl}/functions/v1/audio-generation-callback`
            })
          })

          if (!audioResponse.ok) {
            const errorText = await audioResponse.text()
            console.error('Audio generation webhook failed:', errorText)
            
            // Update status to failed
            await supabase
              .from('notebooks')
              .update({ audio_overview_generation_status: 'failed' })
              .eq('id', notebookId)
          } else {
            console.log('Audio generation webhook called successfully for notebook:', notebookId)
          }
        } catch (error: any) {
          console.error('Background audio generation error:', error)
          
          // Update status to failed
          await supabase
            .from('notebooks')
            .update({ audio_overview_generation_status: 'failed' })
            .eq('id', notebookId)
        }
      })()
    )

    // Return immediately with success status
    return new Response(
      JSON.stringify({
        success: true,
        message: 'Audio generation started',
        status: 'generating'
      }),
      { 
        status: 200, 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
      }
    )

  } catch (error: any) {
    console.error('Error in generate-audio-overview:', error)
    return new Response(
      JSON.stringify({ 
        error: error?.message || 'Failed to start audio generation' 
      }),
      { 
        status: 500, 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
      }
    )
  }
})
