import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

type HistoryEntry = Record<string, any> & {
  id?: string
  selected?: boolean
  script_text?: string | null
  speaker_mode?: string | null
  podcast_type?: string | null
  duration_minutes?: number | null
}

const allowedVoices = new Set(['serena', 'vivian', 'uncle_fu', 'ryan', 'aiden', 'ono_anna', 'sohee', 'eric', 'dylan'])

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...corsHeaders, 'Content-Type': 'application/json' },
})

const pickVoice = (candidate: unknown, fallback: string) => {
  if (typeof candidate !== 'string') return fallback
  if (candidate.startsWith('clone:')) return candidate
  return allowedVoices.has(candidate) ? candidate : fallback
}

const publicSignedUrl = (signedUrl: string, supabaseUrl: string) => {
  const publicUrl = Deno.env.get('PUBLIC_SUPABASE_URL')
    || Deno.env.get('SUPABASE_PUBLIC_URL')
    || 'http://192.168.1.36:8000'
  const target = publicUrl.replace(/\/$/, '')
  return signedUrl
    .replace(/^http:\/\/kong:8000/i, target)
    .replace(/^http:\/\/localhost:8000/i, target)
    .replace(/^http:\/\/127\.0\.0\.1:8000/i, target)
    .replace(supabaseUrl.replace(/\/$/, ''), target)
}

const inferRecoveredCloneEngine = (voice: string, requested?: unknown, source?: unknown) => {
  const explicit = String(requested || source || '').toLowerCase()
  if (['fish-speech-local', 'fish-audio', 'fish', 'fish-speech'].includes(explicit)) return 'fish-speech-local'
  if (explicit === 'qwen-tts-clone') return 'qwen-tts-clone'
  // Existing browser-local profiles created before engine persistence can only be
  // recovered from Storage by id. Preserve obvious Fish clone ids instead of
  // silently falling back to Qwen.
  return voice.toLowerCase().includes('fish') ? 'fish-speech-local' : 'qwen-tts-clone'
}

const recoverCloneSamplePath = async (supabase: any, userId: string, voice: string) => {
  if (!voice.startsWith('clone:')) return null
  const cloneId = voice.slice('clone:'.length)
  const prefix = `${userId}/voice-clones/${cloneId}`
  const { data, error } = await supabase.storage.from('audio').list(prefix, { limit: 20 })
  if (error) {
    console.error('Clone sample lookup failed:', error)
    return null
  }
  const sample = (data || []).find((file: any) => /^sample\.(wav|mp3|m4a|aac|ogg|flac)$/i.test(file?.name || ''))
  return sample ? `${prefix}/${sample.name}` : null
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) return jsonResponse({ error: 'Missing authorization header' }, 401)

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const supabaseAuth = createClient(
      supabaseUrl,
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: authHeader } } }
    )
    const { data: { user }, error: userError } = await supabaseAuth.auth.getUser()
    if (userError || !user) return jsonResponse({ error: 'Unauthorized - invalid or expired token' }, 401)

    const body = await req.json()
    const notebookId = String(body.notebookId || body.notebook_id || '').trim()
    const audioHistoryId = String(body.audioHistoryId || body.audio_history_id || '').trim()
    if (!notebookId || !audioHistoryId) return jsonResponse({ error: 'notebookId and audioHistoryId are required' }, 400)

    const supabase = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')
    const { data: notebook, error: notebookError } = await supabase
      .from('notebooks')
      .select('id,user_id,audio_overview_history,audio_overview_url')
      .eq('id', notebookId)
      .single()
    if (notebookError || !notebook) return jsonResponse({ error: 'Notebook not found' }, 404)
    if (notebook.user_id !== user.id) return jsonResponse({ error: 'Forbidden - you do not own this notebook' }, 403)

    const history = Array.isArray((notebook as any).audio_overview_history)
      ? ((notebook as any).audio_overview_history as HistoryEntry[])
      : []
    const sourceEntry = history.find(entry => entry.id === audioHistoryId)
    if (!sourceEntry) return jsonResponse({ error: 'Audio history entry not found' }, 404)

    if (body.action === 'get-script' || body.getScript === true) {
      const storedScript = String(sourceEntry.script_text || '').trim()
      if (!storedScript) {
        return jsonResponse({
          error: 'Revoice unavailable: this audio history entry has no stored script_text. Regenerate it once, then revoice will be available.'
        }, 409)
      }
      return jsonResponse({
        success: true,
        audioHistoryId,
        scriptText: storedScript,
        podcastType: sourceEntry.podcast_type || (sourceEntry.speaker_mode === 'two' ? 'conversation' : 'narration'),
        speakerMode: sourceEntry.speaker_mode || (sourceEntry.podcast_type === 'narration' ? 'one' : 'two'),
      })
    }

    const requestedScriptText = typeof body.scriptText === 'string' ? body.scriptText.trim() : ''
    const scriptText = String(requestedScriptText || sourceEntry.script_text || '').trim()
    if (!scriptText) {
      return jsonResponse({
        error: 'Revoice unavailable: this audio history entry has no stored script_text. Regenerate it once, then revoice will be available.'
      }, 409)
    }

    const podcastType = ['narration', 'conversation', 'interview'].includes(String(sourceEntry.podcast_type || ''))
      ? String(sourceEntry.podcast_type)
      : sourceEntry.speaker_mode === 'two'
        ? 'conversation'
        : 'narration'
    const speakerMode = podcastType === 'narration' ? 'one' : 'two'
    const voice1 = pickVoice(body.speaker1Voice || body.speaker_1_voice || body.voice, sourceEntry.speaker_1_voice || sourceEntry.voice || 'vivian')
    let voice2 = pickVoice(body.speaker2Voice || body.speaker_2_voice, sourceEntry.speaker_2_voice || (voice1 === 'serena' ? 'vivian' : 'serena'))
    if (speakerMode === 'two' && voice2 === voice1 && !String(voice1).startsWith('clone:')) {
      voice2 = voice1 === 'serena' ? 'vivian' : 'serena'
    }
    if (speakerMode === 'one') voice2 = voice1

    let voiceClone = body.voiceClone && typeof body.voiceClone === 'object' ? body.voiceClone : null
    const cloneVoice = [voice1, voice2].find((voice) => typeof voice === 'string' && voice.startsWith('clone:'))
    if (cloneVoice && !voiceClone?.samplePath) {
      const samplePath = await recoverCloneSamplePath(supabase, user.id, cloneVoice)
      if (!samplePath) return jsonResponse({ error: `Missing voice clone sample for ${cloneVoice}` }, 400)
      voiceClone = {
        engine: inferRecoveredCloneEngine(cloneVoice, body.tts_engine, sourceEntry.tts_engine),
        name: cloneVoice.slice('clone:'.length),
        samplePath,
      }
    }

    const requestedEngine = String(voiceClone?.engine || body.tts_engine || sourceEntry.tts_engine || 'qwen-tts-clone').toLowerCase()
    const cloneEngine = ['fish-speech-local', 'fish-audio', 'fish', 'fish-speech'].includes(requestedEngine)
      ? 'fish-speech-local'
      : 'qwen-tts-clone'
    const hasClone = Boolean(cloneVoice && voiceClone?.samplePath)
    const ttsEngine = hasClone ? cloneEngine : 'qwen-tts'

    const pendingAudioOverview = {
      voice: voice1,
      speaker_mode: speakerMode,
      podcast_type: podcastType,
      speaker_1_voice: voice1,
      speaker_2_voice: voice2,
      speaker_1_label: podcastType === 'interview' ? 'Intervieweur' : speakerMode === 'two' ? 'Locuteur 1' : 'Narrateur',
      speaker_2_label: podcastType === 'interview' ? 'Auteur invité' : 'Locuteur 2',
      tts_engine: ttsEngine,
      voice_clone_name: hasClone ? (voiceClone.name || String(cloneVoice).slice('clone:'.length)) : undefined,
      voice_clone_sample_path: hasClone ? voiceClone.samplePath : undefined,
      text_model: sourceEntry.text_model || null,
      duration_minutes: sourceEntry.duration_minutes || null,
      script_text: scriptText,
      revoice_of: audioHistoryId,
      requested_at: new Date().toISOString(),
    }

    await supabase.from('notebooks').update({
      audio_overview_generation_status: 'generating',
      audio_overview_pending: pendingAudioOverview,
    } as any).eq('id', notebookId)

    const payload = {
      model: hasClone ? cloneEngine : 'qwen-tts',
      input: scriptText,
      voice: voice1,
      speaker_mode: speakerMode,
      podcast_type: podcastType,
      tts_engine: ttsEngine,
      voice_clone_name: pendingAudioOverview.voice_clone_name,
      voice_clone_sample_path: pendingAudioOverview.voice_clone_sample_path,
      reference_audio_path: pendingAudioOverview.voice_clone_sample_path,
      reference_text: hasClone ? '' : undefined,
      speaker_1_voice: voice1,
      speaker_2_voice: voice2,
      speakerVoiceConfigs: speakerMode === 'two'
        ? [
            { speaker: 'Locuteur 1', voice: voice1, reference_audio_path: hasClone && voice1 === cloneVoice ? voiceClone.samplePath : undefined, tts_engine: voice1 === cloneVoice ? cloneEngine : 'qwen-tts' },
            { speaker: 'Locuteur 2', voice: voice2, reference_audio_path: hasClone && voice2 === cloneVoice ? voiceClone.samplePath : undefined, tts_engine: voice2 === cloneVoice ? cloneEngine : 'qwen-tts' },
          ]
        : [
            { speaker: 'Narrateur', voice: voice1, reference_audio_path: hasClone ? voiceClone.samplePath : undefined, tts_engine: hasClone ? cloneEngine : 'qwen-tts' },
          ],
      response_format: 'wav',
      duration_minutes: sourceEntry.duration_minutes || undefined,
      max_new_tokens: hasClone ? 2200 : 13000,
      temperature: hasClone && cloneEngine === 'fish-speech-local' ? 0.6 : 0.15,
      top_p: hasClone && cloneEngine === 'fish-speech-local' ? 0.7 : 0.8,
      seed: 42,
    }

    // Revoice can take >100s with local clone engines. Supabase Edge workers are
    // killed by their wall-clock supervisor before long TTS responses arrive,
    // which makes the TTS proxy log BrokenPipe after it successfully generated
    // the WAV. Dispatch to a local async worker and return immediately.
    const workerUrl = Deno.env.get('REVOICE_WORKER_URL') || 'http://192.168.1.36:15012/revoice'
    const workerAuth = Deno.env.get('REVOICE_WORKER_AUTH') || Deno.env.get('NOTEBOOK_GENERATION_AUTH') || ''
    const workerResponse = await fetch(workerUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(workerAuth ? { Authorization: workerAuth } : {}),
      },
      body: JSON.stringify({
        notebook_id: notebookId,
        pending: pendingAudioOverview,
        payload,
      }),
    })
    if (!workerResponse.ok) {
      const errorText = await workerResponse.text()
      await supabase.from('notebooks').update({ audio_overview_generation_status: 'failed', audio_overview_pending: null } as any).eq('id', notebookId)
      return jsonResponse({ error: `Revoice worker failed: ${errorText.slice(0, 1000)}` }, 502)
    }

    const workerResult = await workerResponse.json().catch(() => ({}))
    return jsonResponse({
      success: true,
      message: 'Revoice generation started',
      status: 'generating',
      jobId: workerResult.job_id || null,
    })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to revoice audio'
    console.error('revoice-audio-overview error:', error)
    return jsonResponse({ error: message }, 400)
  }
})
