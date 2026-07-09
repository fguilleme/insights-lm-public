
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
    const payload = await req.json()
    console.log('Document processing callback received:', payload);

    const { source_id, content, summary, display_name, title, status, error } = payload

    if (!source_id) {
      return new Response(
        JSON.stringify({ error: 'source_id is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Initialize Supabase client
    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    const { data: existingSource, error: sourceLookupError } = await supabaseClient
      .from('sources')
      .select('id, title, processing_status')
      .eq('id', source_id)
      .maybeSingle()

    if (sourceLookupError) {
      console.error('Error fetching source before callback update:', sourceLookupError)
      return new Response(
        JSON.stringify({ error: 'Failed to look up source', details: sourceLookupError }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (!existingSource) {
      console.log('Skipping callback because the source no longer exists:', source_id)
      return new Response(
        JSON.stringify({ success: true, skipped: true, reason: 'source_missing' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (existingSource.processing_status === 'cancelled') {
      console.log('Skipping callback because the source was cancelled:', source_id)
      return new Response(
        JSON.stringify({ success: true, skipped: true, reason: 'source_cancelled' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Prepare update data
    const updateData: any = {
      processing_status: status || 'completed',
      updated_at: new Date().toISOString()
    }

    if (content) {
      updateData.content = content
    }

    if (summary) {
      updateData.summary = summary
    }

    // Use title if provided, otherwise use display_name, for backward compatibility
    if (title) {
      updateData.title = title
    } else if (display_name) {
      updateData.title = display_name
    }

    if (error) {
      updateData.processing_status = 'failed'
      console.error('Document processing failed:', error)
    }

    console.log('Updating source with data:', updateData);

    // Update the source record
    const { data, error: updateError } = await supabaseClient
      .from('sources')
      .update(updateData)
      .eq('id', source_id)
      .neq('processing_status', 'cancelled')
      .select()
      .maybeSingle()

    if (updateError) {
      console.error('Error updating source:', updateError)
      return new Response(
        JSON.stringify({ error: 'Failed to update source', details: updateError }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (!data) {
      console.log('Skipping callback because the source disappeared or was cancelled during update:', source_id)
      return new Response(
        JSON.stringify({ success: true, skipped: true, reason: 'source_disappeared_or_cancelled' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    console.log('Source updated successfully:', data);

    // If the initial notebook title/content generation is still spinning, unblock it
    // from the processed source itself. The n8n title workflow can accept work in
    // background without later updating the notebook, so completed source callbacks
    // are the reliable point where we know we have title/summary/content.
    if ((updateData.processing_status || status || 'completed') === 'completed') {
      const { data: notebook, error: notebookLookupError } = await supabaseClient
        .from('notebooks')
        .select('id, title, generation_status')
        .eq('id', data.notebook_id)
        .maybeSingle()

      if (notebookLookupError) {
        console.error('Notebook lookup error after source callback:', notebookLookupError)
      } else if (notebook && ['pending', 'generating'].includes(notebook.generation_status || '')) {
        const sourceTitle = String(updateData.title || data.display_name || data.title || 'Notebook').trim()
        const sourceSummary = String(updateData.summary || data.summary || '').trim()
        const cleanTitle = sourceTitle.replace(/\s+/g, ' ').slice(0, 140) || 'Notebook'
        const cleanSummary = sourceSummary.replace(/\s+/g, ' ').slice(0, 700) || null
        const exampleQuestions = [
          'Quels sont les points clés ?',
          'Quel contexte faut-il retenir ?',
          'Quelles idées sont importantes ?',
          'Quels détails méritent attention ?',
          'Que peut-on conclure ?'
        ]

        const { error: notebookUpdateError } = await supabaseClient
          .from('notebooks')
          .update({
            title: cleanTitle,
            description: cleanSummary,
            icon: '📝',
            color: 'gray',
            example_questions: exampleQuestions,
            generation_status: 'completed',
            updated_at: new Date().toISOString()
          })
          .eq('id', data.notebook_id)
          .in('generation_status', ['pending', 'generating'])

        if (notebookUpdateError) {
          console.error('Notebook fallback update error:', notebookUpdateError)
        } else {
          console.log('Notebook generation completed from processed source callback:', data.notebook_id)
        }
      }
    }

    return new Response(
      JSON.stringify({ success: true, message: 'Source updated successfully', data }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )

  } catch (error) {
    console.error('Error in process-document-callback function:', error)
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})
