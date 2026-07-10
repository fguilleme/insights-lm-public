import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

type HistoryEntry = Record<string, unknown> & {
  id?: string
  selected?: boolean
  audio_path?: string | null
  audio_url?: string | null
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

const updateAudioHistory = (
  history: HistoryEntry[],
  currentAudioPath: string,
  audioUrl: string,
  expiresAtIso: string,
) => {
  const matchedId = history.find(entry => entry.selected || entry.audio_path === currentAudioPath || entry.audio_url === audioUrl)?.id ?? null
  let matched = false

  const updated = history.map(entry => {
    const isMatch = Boolean(matchedId && entry.id === matchedId) || (!matchedId && entry.audio_path === currentAudioPath)
    if (!isMatch) {
      return { ...entry, selected: false }
    }
    matched = true
    return {
      ...entry,
      selected: true,
      audio_url: audioUrl,
      audio_url_expires_at: expiresAtIso,
      audio_path: entry.audio_path || currentAudioPath || null,
      status: entry.status || 'completed',
    }
  })

  if (!matched) {
    updated.push({
      id: crypto.randomUUID(),
      selected: true,
      status: 'completed',
      audio_url: audioUrl,
      audio_path: currentAudioPath || null,
      audio_url_expires_at: expiresAtIso,
      created_at: new Date().toISOString(),
    })
  }

  return updated
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: 'Missing authorization header' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!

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

    const { notebookId } = await req.json()

    if (!notebookId) {
      throw new Error('Notebook ID is required')
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    const { data: notebook, error: fetchError } = await supabase
      .from('notebooks')
      .select('audio_overview_url, audio_url_expires_at, audio_overview_history, user_id')
      .eq('id', notebookId)
      .single()

    if (fetchError) {
      console.error('Error fetching notebook:', fetchError)
      throw new Error('Failed to fetch notebook')
    }

    if (notebook.user_id !== user.id) {
      console.error('User does not own this notebook:', { userId: user.id, ownerId: notebook.user_id })
      return new Response(
        JSON.stringify({ error: 'Forbidden - you do not own this notebook' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (!notebook.audio_overview_url) {
      throw new Error('No audio overview URL found')
    }

    const urlParts = notebook.audio_overview_url.split('/')
    const bucketIndex = urlParts.findIndex((part: string) => part === 'audio')

    if (bucketIndex === -1) {
      throw new Error('Invalid audio URL format')
    }

    const filePath = urlParts.slice(bucketIndex + 1).join('/')
    console.log('Refreshing signed URL for path:', filePath)

    const { data: signedUrlData, error: signError } = await supabase.storage
      .from('audio')
      .createSignedUrl(filePath, 86400)

    if (signError) {
      console.error('Error creating signed URL:', signError)
      throw new Error('Failed to create signed URL')
    }

    const newExpiryTime = new Date()
    newExpiryTime.setHours(newExpiryTime.getHours() + 24)
    const refreshedAudioHistory = updateAudioHistory(
      asArray((notebook as any).audio_overview_history),
      extractStoragePath(notebook.audio_overview_url, 'audio'),
      signedUrlData.signedUrl,
      newExpiryTime.toISOString(),
    )

    const { error: updateError } = await supabase
      .from('notebooks')
      .update({
        audio_overview_url: signedUrlData.signedUrl,
        audio_url_expires_at: newExpiryTime.toISOString(),
        audio_overview_generation_status: 'completed',
        audio_overview_history: refreshedAudioHistory,
      })
      .eq('id', notebookId)

    if (updateError) {
      console.error('Error updating notebook:', updateError)
      throw new Error('Failed to update notebook with new URL')
    }

    console.log('Successfully refreshed audio URL for notebook:', notebookId)

    return new Response(
      JSON.stringify({
        success: true,
        audioUrl: signedUrlData.signedUrl,
        expiresAt: newExpiryTime.toISOString()
      }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )

  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Failed to refresh audio URL'
    console.error('Error in refresh-audio-url function:', error)
    return new Response(
      JSON.stringify({
        error: message
      }),
      {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    )
  }
})
