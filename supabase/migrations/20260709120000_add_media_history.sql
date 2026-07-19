-- Add media history columns for InsightsLM media versioning
UPDATE storage.buckets
SET allowed_mime_types = ARRAY[
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/x-aac',
  'audio/x-mp4a-latm',
  'audio/ogg',
  'audio/flac',
  'audio/x-flac'
]
WHERE id = 'audio';

ALTER TABLE public.notebooks
  ADD COLUMN IF NOT EXISTS audio_overview_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS video_overview_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS audio_overview_pending jsonb,
  ADD COLUMN IF NOT EXISTS video_overview_custom_style text;

-- Backfill legacy rows defensively in case defaults are not applied automatically.
UPDATE public.notebooks
SET
  audio_overview_history = COALESCE(audio_overview_history, '[]'::jsonb),
  video_overview_history = COALESCE(video_overview_history, '[]'::jsonb)
WHERE audio_overview_history IS NULL
   OR video_overview_history IS NULL;

-- Existing notebooks already had one current audio URL before history existed.
-- Seed a first legacy entry so the UI shows an audio history immediately.
UPDATE public.notebooks
SET audio_overview_history = jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
  'id', extensions.uuid_generate_v4()::text,
  'created_at', COALESCE(updated_at, created_at, now()),
  'status', COALESCE(audio_overview_generation_status, 'completed'),
  'selected', true,
  'audio_url', audio_overview_url,
  'audio_url_expires_at', audio_url_expires_at,
  'audio_path', NULL,
  'voice', NULL,
  'speaker_mode', NULL,
  'text_model', NULL,
  'duration_minutes', NULL,
  'attached_video', CASE
    WHEN video_overview_url IS NOT NULL OR video_overview_preview_url IS NOT NULL OR jsonb_array_length(video_overview_slides) > 0 THEN jsonb_strip_nulls(jsonb_build_object(
      'id', extensions.uuid_generate_v4()::text,
      'video_url', video_overview_url,
      'video_url_expires_at', video_url_expires_at,
      'preview_url', video_overview_preview_url,
      'style', video_overview_style,
      'aspect', video_overview_aspect,
      'interval_seconds', video_overview_interval_seconds,
      'slides', video_overview_slides,
      'captured_at', now(),
      'selected', true
    ))
    ELSE NULL
  END
)))
WHERE audio_overview_url IS NOT NULL
  AND jsonb_array_length(audio_overview_history) = 0;

-- n8n's Podcast Generation workflow writes audio_overview_url directly to notebooks,
-- bypassing the edge callback. Keep history robust at the database boundary.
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
  IF NEW.audio_overview_url IS NULL THEN
    RETURN NEW;
  END IF;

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

  -- Selecting an existing audio updates audio_overview_url back to an older URL.
  -- That must not create a duplicate history card; the frontend already sends
  -- audio_overview_history with the selected flags adjusted.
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
    'audio_path', NULL,
    'voice', COALESCE(pending->>'voice', pending->>'speaker_1_voice'),
    'speaker_mode', pending->>'speaker_mode',
    'podcast_type', pending->>'podcast_type',
    'speaker_1_voice', pending->>'speaker_1_voice',
    'speaker_2_voice', pending->>'speaker_2_voice',
    'tts_engine', pending->>'tts_engine',
    'voice_clone_name', pending->>'voice_clone_name',
    'voice_clone_sample_path', pending->>'voice_clone_sample_path',
    'text_model', pending->>'text_model',
    'duration_minutes', CASE
      WHEN pending ? 'duration_minutes' THEN NULLIF(pending->>'duration_minutes', '')::numeric
      ELSE NULL
    END
  ));

  NEW.audio_overview_history := normalized_history || jsonb_build_array(new_entry);
  NEW.audio_overview_pending := NULL;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS append_audio_overview_history_on_url_change ON public.notebooks;
CREATE TRIGGER append_audio_overview_history_on_url_change
BEFORE INSERT OR UPDATE OF audio_overview_url ON public.notebooks
FOR EACH ROW
EXECUTE FUNCTION public.append_audio_overview_history_on_url_change();


-- Remove duplicate audio history cards caused by selecting an existing audio while the
-- URL-change trigger still appended every non-last URL. Keep the newest copy per URL
-- and preserve selection for the current audio URL.
WITH notebooks_with_history AS (
  SELECT id, audio_overview_url, audio_overview_history
  FROM public.notebooks
  WHERE jsonb_array_length(audio_overview_history) > 1
), deduped AS (
  SELECT
    n.id,
    COALESCE(jsonb_agg(
      CASE
        WHEN item->>'audio_url' IS NOT DISTINCT FROM n.audio_overview_url THEN item || jsonb_build_object('selected', true)
        ELSE item || jsonb_build_object('selected', false)
      END
      ORDER BY ord
    ), '[]'::jsonb) AS cleaned_history
  FROM notebooks_with_history n
  JOIN LATERAL (
    SELECT DISTINCT ON (entry->>'audio_url') entry AS item, ord
    FROM jsonb_array_elements(n.audio_overview_history) WITH ORDINALITY AS entries(entry, ord)
    ORDER BY entry->>'audio_url', ord DESC
  ) kept ON true
  GROUP BY n.id
)
UPDATE public.notebooks target
SET audio_overview_history = deduped.cleaned_history
FROM deduped
WHERE target.id = deduped.id
  AND target.audio_overview_history IS DISTINCT FROM deduped.cleaned_history;
-- Allow authenticated users to manage their own voice-clone reference samples
-- under audio/<user_id>/voice-clones/<profile>/sample.<ext>.

DROP POLICY IF EXISTS "Users can upload their own voice clone samples" ON storage.objects;
CREATE POLICY "Users can upload their own voice clone samples"
ON storage.objects
FOR INSERT
TO public
WITH CHECK (
  bucket_id = 'audio'
  AND auth.role() = 'authenticated'
  AND ((storage.foldername(name))[1])::uuid = auth.uid()
  AND (storage.foldername(name))[2] = 'voice-clones'
);

DROP POLICY IF EXISTS "Users can view their own voice clone samples" ON storage.objects;
CREATE POLICY "Users can view their own voice clone samples"
ON storage.objects
FOR SELECT
TO public
USING (
  bucket_id = 'audio'
  AND auth.role() = 'authenticated'
  AND ((storage.foldername(name))[1])::uuid = auth.uid()
  AND (storage.foldername(name))[2] = 'voice-clones'
);

DROP POLICY IF EXISTS "Users can update their own voice clone samples" ON storage.objects;
CREATE POLICY "Users can update their own voice clone samples"
ON storage.objects
FOR UPDATE
TO public
USING (
  bucket_id = 'audio'
  AND auth.role() = 'authenticated'
  AND ((storage.foldername(name))[1])::uuid = auth.uid()
  AND (storage.foldername(name))[2] = 'voice-clones'
)
WITH CHECK (
  bucket_id = 'audio'
  AND auth.role() = 'authenticated'
  AND ((storage.foldername(name))[1])::uuid = auth.uid()
  AND (storage.foldername(name))[2] = 'voice-clones'
);

DROP POLICY IF EXISTS "Users can delete their own voice clone samples" ON storage.objects;
CREATE POLICY "Users can delete their own voice clone samples"
ON storage.objects
FOR DELETE
TO public
USING (
  bucket_id = 'audio'
  AND auth.role() = 'authenticated'
  AND ((storage.foldername(name))[1])::uuid = auth.uid()
  AND (storage.foldername(name))[2] = 'voice-clones'
);
