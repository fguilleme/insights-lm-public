import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

type HistoryEntry = Record<string, unknown> & {
  id?: string
  selected?: boolean
}

const asArray = (value: unknown): HistoryEntry[] => Array.isArray(value) ? value as HistoryEntry[] : []

const extractStoragePath = (signedUrl: string, bucket: string): string => {
  if (!signedUrl) return ''
  const markers = [
    `/object/sign/${bucket}/`,
    `/object/public/${bucket}/`,
    `/${bucket}/`,
  ]

  for (const marker of markers) {
    const index = signedUrl.indexOf(marker)
    if (index >= 0) {
      return signedUrl.slice(index + marker.length).replace(/^\/+/, '')
    }
  }

  const fallback = signedUrl.split(`/${bucket}/`).pop()
  return fallback ? fallback.replace(/^\/+/, '') : ''
}

const findSelectedEntry = (history: HistoryEntry[]): HistoryEntry | null => {
  const selected = history.find(entry => entry?.selected)
  if (selected) return selected
  return history.length > 0 ? history[history.length - 1] : null
}

const buildVideoSnapshot = (
  notebook: Record<string, unknown>,
  selectedVideoHistory: HistoryEntry | null,
  capturedAt: string,
) => {
  const videoUrl = typeof notebook.video_overview_url === 'string' ? notebook.video_overview_url : ''
  const previewUrl = typeof notebook.video_overview_preview_url === 'string' ? notebook.video_overview_preview_url : ''
  const slides = asArray(notebook.video_overview_slides)

  if (!videoUrl && !previewUrl && slides.length === 0) {
    return null
  }

  return {
    id: (selectedVideoHistory?.id as string) || crypto.randomUUID(),
    video_url: videoUrl || null,
    video_url_expires_at: typeof notebook.video_url_expires_at === 'string' ? notebook.video_url_expires_at : null,
    preview_url: previewUrl || null,
    style: typeof notebook.video_overview_style === 'string' ? notebook.video_overview_style : null,
    aspect: typeof notebook.video_overview_aspect === 'string' ? notebook.video_overview_aspect : null,
    interval_seconds: typeof notebook.video_overview_interval_seconds === 'number' ? notebook.video_overview_interval_seconds : null,
    slides,
    captured_at: capturedAt,
    selected: true,
  }
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const body = await req.json()
    console.log('Audio generation callback received:', body)

    const { notebook_id, audio_url, status, error: callbackError } = body

    if (!notebook_id) {
      return new Response(
        JSON.stringify({ error: 'Notebook ID is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const supabase = createClient(supabaseUrl, supabaseServiceKey)

    const { data: notebook, error: notebookError } = await supabase
      .from('notebooks')
      .select('id, audio_overview_history, video_overview_history, audio_overview_url, audio_url_expires_at, video_overview_url, video_url_expires_at, video_overview_style, video_overview_aspect, video_overview_interval_seconds, video_overview_preview_url, video_overview_slides')
      .eq('id', notebook_id)
      .single()

    if (notebookError || !notebook) {
      console.error('Notebook lookup error:', notebookError)
      return new Response(
        JSON.stringify({ error: 'Notebook not found' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (status === 'success' && audio_url) {
      const nowIso = new Date().toISOString()
      const expiresAt = new Date()
      expiresAt.setHours(expiresAt.getHours() + 24)

      const audioHistory = asArray((notebook as any).audio_overview_history)
      const videoHistory = asArray((notebook as any).video_overview_history)
      const selectedVideoHistory = findSelectedEntry(videoHistory)
      const audioPath = extractStoragePath(audio_url, 'audio')
      const attachedVideo = buildVideoSnapshot(notebook as any, selectedVideoHistory, nowIso)
      const audioHistoryId = crypto.randomUUID()
      const updatedAudioHistory = [
        ...audioHistory.map(entry => ({ ...entry, selected: false })),
        {
          id: audioHistoryId,
          created_at: nowIso,
          status: 'completed',
          selected: true,
          audio_url,
          audio_path: audioPath || null,
          audio_url_expires_at: expiresAt.toISOString(),
          voice: typeof body.voice === 'string' ? body.voice : null,
          speaker_mode: typeof body.speaker_mode === 'string' ? body.speaker_mode : null,
          speaker_1_voice: typeof body.speaker_1_voice === 'string' ? body.speaker_1_voice : null,
          speaker_2_voice: typeof body.speaker_2_voice === 'string' ? body.speaker_2_voice : null,
          speaker_1_label: typeof body.speaker_1_label === 'string' ? body.speaker_1_label : null,
          speaker_2_label: typeof body.speaker_2_label === 'string' ? body.speaker_2_label : null,
          text_model: typeof body.text_model === 'string' ? body.text_model : null,
          duration_minutes: typeof body.duration_minutes === 'number' ? body.duration_minutes : null,
          attached_video: attachedVideo,
        },
      ]

      const { error: updateError } = await supabase
        .from('notebooks')
        .update({
          audio_overview_url: audio_url,
          audio_url_expires_at: expiresAt.toISOString(),
          audio_overview_generation_status: 'completed',
          audio_overview_history: updatedAudioHistory,
        })
        .eq('id', notebook_id)

      if (updateError) {
        console.error('Error updating notebook with audio URL:', updateError)
        throw updateError
      }

      console.log('Audio overview completed successfully for notebook:', notebook_id, 'history id:', audioHistoryId)
    } else {
      const { error: updateError } = await supabase
        .from('notebooks')
        .update({
          audio_overview_generation_status: 'failed'
        })
        .eq('id', notebook_id)

      if (updateError) {
        console.error('Error updating notebook status to failed:', updateError)
        throw updateError
      }

      console.log('Audio generation failed for notebook:', notebook_id, 'Error:', callbackError)
    }

    return new Response(
      JSON.stringify({ success: true }),
      {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      }
    )

  } catch (callbackError: any) {
    console.error('Error in audio-generation-callback:', callbackError)
    return new Response(
      JSON.stringify({
        error: callbackError.message || 'Failed to process callback'
      }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }
})
