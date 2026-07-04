-- Add illustrated video overview fields to notebooks.
ALTER TABLE public.notebooks
  ADD COLUMN IF NOT EXISTS video_overview_generation_status text,
  ADD COLUMN IF NOT EXISTS video_overview_url text,
  ADD COLUMN IF NOT EXISTS video_url_expires_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS video_overview_style text,
  ADD COLUMN IF NOT EXISTS video_overview_aspect text,
  ADD COLUMN IF NOT EXISTS video_overview_interval_seconds integer;
