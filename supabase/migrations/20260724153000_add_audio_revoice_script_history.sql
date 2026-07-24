-- Store the cleaned spoken script with each generated audio history entry.
-- Revoice needs the exact script so it can synthesize a new voice without
-- asking the LLM to rewrite/regenerate the podcast.

CREATE OR REPLACE FUNCTION public.append_audio_overview_history_on_url_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  history jsonb := COALESCE(NEW.audio_overview_history, '[]'::jsonb);
  normalized_history jsonb;
  last_audio_url text := history->-1->>'audio_url';
  existing_audio_url_count integer := 0;
  pending jsonb := COALESCE(NEW.audio_overview_pending, '{}'::jsonb);
  new_entry jsonb;
BEGIN
  -- n8n's Supabase node may send JSON.stringify(...) into a jsonb column.
  -- Postgres accepts that as a jsonb string; reparse it so pending->>'voice',
  -- pending->>'script_text', etc. work consistently.
  IF jsonb_typeof(pending) = 'string' THEN
    BEGIN
      pending := (pending #>> '{}')::jsonb;
    EXCEPTION WHEN others THEN
      pending := '{}'::jsonb;
    END;
  END IF;

  IF NEW.audio_overview_url IS NULL THEN
    RETURN NEW;
  END IF;

  NEW.audio_overview_url := replace(NEW.audio_overview_url, 'http://localhost:8000', 'http://192.168.1.36:8000');
  NEW.audio_overview_url := replace(NEW.audio_overview_url, 'http://127.0.0.1:8000', 'http://192.168.1.36:8000');

  IF TG_OP = 'UPDATE'
     AND NEW.audio_overview_url IS NOT DISTINCT FROM OLD.audio_overview_url THEN
    RETURN NEW;
  END IF;

  IF last_audio_url IS NOT DISTINCT FROM NEW.audio_overview_url THEN
    RETURN NEW;
  END IF;

  SELECT count(*)
  INTO existing_audio_url_count
  FROM jsonb_array_elements(history) AS item
  WHERE item->>'audio_url' IS NOT DISTINCT FROM NEW.audio_overview_url;

  IF existing_audio_url_count > 0 THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(jsonb_agg(item || jsonb_build_object('selected', false)), '[]'::jsonb)
  INTO normalized_history
  FROM jsonb_array_elements(history) AS item;

  new_entry := jsonb_strip_nulls(jsonb_build_object(
    'id', extensions.uuid_generate_v4()::text,
    'created_at', now(),
    'status', COALESCE(NEW.audio_overview_generation_status, 'completed'),
    'selected', true,
    'audio_url', NEW.audio_overview_url,
    'audio_url_expires_at', NEW.audio_url_expires_at,
    'audio_path', pending->>'audio_path',
    'voice', COALESCE(pending->>'voice', pending->>'speaker_1_voice'),
    'speaker_mode', pending->>'speaker_mode',
    'podcast_type', pending->>'podcast_type',
    'speaker_1_voice', COALESCE(pending->>'speaker_1_voice', pending->>'voice'),
    'speaker_2_voice', COALESCE(pending->>'speaker_2_voice', pending->>'speaker_1_voice', pending->>'voice'),
    'speaker_1_label', pending->>'speaker_1_label',
    'speaker_2_label', pending->>'speaker_2_label',
    'tts_engine', pending->>'tts_engine',
    'voice_clone_name', pending->>'voice_clone_name',
    'voice_clone_sample_path', pending->>'voice_clone_sample_path',
    'text_model', pending->>'text_model',
    'duration_minutes', CASE
      WHEN pending ? 'duration_minutes' THEN NULLIF(pending->>'duration_minutes', '')::numeric
      ELSE NULL
    END,
    'script_text', pending->>'script_text',
    'revoice_of', pending->>'revoice_of'
  ));

  NEW.audio_overview_history := normalized_history || jsonb_build_array(new_entry);
  NEW.audio_overview_pending := NULL;
  RETURN NEW;
END;
$$;
