import React, { useState, useEffect, useMemo, useRef, ChangeEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Card } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { ScrollArea } from '@/components/ui/scroll-area';
import { MoreVertical, Plus, Edit, Bot, User, Loader2, AlertCircle, CheckCircle2, RefreshCw, Video, ChevronLeft, ChevronRight, XCircle, Volume2, Download, Trash2 } from 'lucide-react';
import { useNotes, Note } from '@/hooks/useNotes';
import { useAudioOverview } from '@/hooks/useAudioOverview';
import { useVideoOverview } from '@/hooks/useVideoOverview';
import { useNotebooks } from '@/hooks/useNotebooks';
import { useSources } from '@/hooks/useSources';
import { useQueryClient } from '@tanstack/react-query';
import { browserSafeId } from '@/lib/browserSafeId';
import { supabase } from '@/integrations/supabase/client';
import NoteEditor from './NoteEditor';
import AudioPlayer from './AudioPlayer';
import { Citation } from '@/types/message';

interface StudioSidebarProps {
  notebookId?: string;
  isExpanded?: boolean;
  onCitationClick?: (citation: Citation) => void;
}

type VoiceCloneProfile = {
  id: string;
  name: string;
  samplePath: string;
  fileName: string;
  engine?: 'qwen-tts-clone' | 'fish-speech-local';
  userId?: string | null;
  updatedAt?: string;
};

const VOICE_CLONES_STORAGE_KEY = 'insightslm.voiceClones.v1';

const normalizeCloneName = (name: string) => name.trim().toLowerCase();

const slugifyCloneName = (name: string) =>
  name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'voice-clone';

const inferCloneEngine = (profile: Pick<VoiceCloneProfile, 'id' | 'name'> & { engine?: string | null }) => {
  const explicit = String(profile.engine || '').toLowerCase();
  if (['fish-speech-local', 'fish-audio', 'fish', 'fish-speech'].includes(explicit)) return 'fish-speech-local' as const;
  if (explicit === 'qwen-tts-clone') return 'qwen-tts-clone' as const;
  const marker = `${profile.id || ''} ${profile.name || ''}`.toLowerCase();
  return marker.includes('fish') ? 'fish-speech-local' as const : 'qwen-tts-clone' as const;
};

const loadStoredVoiceClones = (): VoiceCloneProfile[] => {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(VOICE_CLONES_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(profile => profile && typeof profile.id === 'string' && typeof profile.name === 'string' && typeof profile.samplePath === 'string')
      .map(profile => ({ ...profile, engine: inferCloneEngine(profile) }));
  } catch {
    return [];
  }
};

const saveStoredVoiceClones = (profiles: VoiceCloneProfile[]) => {
  if (typeof window === 'undefined') return;
  window.localStorage.setItem(VOICE_CLONES_STORAGE_KEY, JSON.stringify(profiles));
};

type AudioHistoryEntry = {
  id: string;
  selected?: boolean;
  created_at?: string;
  status?: string;
  audio_url?: string | null;
  audio_url_expires_at?: string | null;
  audio_path?: string | null;
  voice?: string | null;
  speaker_mode?: string | null;
  podcast_type?: string | null;
  speaker_1_voice?: string | null;
  speaker_2_voice?: string | null;
  speaker_1_label?: string | null;
  speaker_2_label?: string | null;
  tts_engine?: string | null;
  voice_clone_name?: string | null;
  voice_clone_sample_path?: string | null;
  text_model?: string | null;
  duration_minutes?: number | null;
  script_text?: string | null;
  script_available?: boolean | null;
  revoice_of?: string | null;
  attached_video?: {
    id?: string;
    video_url?: string | null;
    video_url_expires_at?: string | null;
    preview_url?: string | null;
    style?: string | null;
    aspect?: string | null;
    interval_seconds?: number | null;
    slides?: any[] | null;
    captured_at?: string | null;
  } | null;
};

type SlideImageVariant = {
  id: string;
  created_at?: string;
  selected?: boolean;
  status?: string;
  image_url?: string;
  image_storage_path?: string;
  provider?: string;
  description?: string;
  style?: string;
  aspect?: string;
  image_provider?: string;
  image_model?: string;
  image_steps?: number | null;
  image_prompt?: string;
  error_message?: string;
};

type SlideMotionVariant = {
  id: string;
  created_at?: string;
  selected?: boolean;
  status?: string;
  motion_video_url?: string;
  motion_video_path?: string;
  motion_provider?: string;
};

type VideoSlideHistory = {
  id: string;
  index: number;
  status?: string;
  description?: string;
  text?: string;
  provider?: string;
  style?: string;
  aspect?: string;
  image_provider?: string;
  image_model?: string;
  image_steps?: number | null;
  image_prompt?: string;
  error_message?: string;
  image_url?: string;
  image_storage_path?: string;
  motion_status?: string;
  motion_provider?: string;
  motion_video_url?: string;
  motion_video_path?: string;
  selected_image_variant_id?: string | null;
  selected_motion_variant_id?: string | null;
  image_variants: SlideImageVariant[];
  motion_variants: SlideMotionVariant[];
};

const toArray = <T,>(value: unknown): T[] => Array.isArray(value) ? value as T[] : [];

const formatDateTime = (value?: string | null) => {
  if (!value) return 'inconnu';
  try {
    return new Date(value).toLocaleString('fr-FR');
  } catch {
    return value;
  }
};

const cleanVisibleImageDescription = (value?: string | null) => {
  let text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const markers = ['visual scene in english:', 'scene:'];
  const lower = text.toLowerCase();
  for (const marker of markers) {
    const pos = lower.lastIndexOf(marker);
    if (pos >= 0) text = text.slice(pos + marker.length).trim();
  }
  text = text.split(/(?:[;,]\s*)?(?:single clear frame|single clear scene|preserve the scene facts|strong composition|expressive lighting|show concrete people|keep each slide|no readable text|no typography|no letters|no readable words|no captions|no subtitles|no labels|no signs|no watermark|no user interface|no poster text|no diagrams|no text blocks)\b/i)[0];
  text = text
    .replace(/\b(?:portrait\s+9:16\s+vertical\s+composition|landscape\s+16:9\s+widescreen\s+composition)\b,?\s*/gi, '')
    .replace(/\btopic\s*:\s*[^,]{0,140},\s*/gi, '')
    .replace(/\bhigh quality cinematic documentary illustration\b,?\s*/gi, '')
    .replace(/^(visual style|style|image style)\s*:\s*/i, '')
    .replace(/(?:^|,\s*)(?:and\s+)?(?:no\s+)?(?:typography|letters|readable words|captions|subtitles|labels|signs|watermark|user interface|poster text|diagrams|text blocks)\b[^,]*(?=,|$)/gi, '')
    .replace(/\s*,\s*,+/g, ',')
    .replace(/^\s*,\s*|\s*,\s*$/g, '')
    .trim();
  return text;
};


const normalizeAudioHistory = (value: unknown): AudioHistoryEntry[] => {
  const history = toArray<any>(value)
    .filter(entry => entry && typeof entry === 'object')
    .map((entry, index) => {
      const id = String(entry.id || `audio-history-${index}-${browserSafeId()}`);
      return {
        id,
        selected: Boolean(entry.selected),
        created_at: entry.created_at,
        status: entry.status || 'completed',
        audio_url: entry.audio_url || null,
        audio_url_expires_at: entry.audio_url_expires_at || null,
        audio_path: entry.audio_path || null,
        voice: entry.voice || null,
        speaker_mode: entry.speaker_mode || null,
        podcast_type: entry.podcast_type || null,
        speaker_1_voice: entry.speaker_1_voice || null,
        speaker_2_voice: entry.speaker_2_voice || null,
        speaker_1_label: entry.speaker_1_label || null,
        speaker_2_label: entry.speaker_2_label || null,
        text_model: entry.text_model || null,
        duration_minutes: entry.duration_minutes || null,
        script_text: entry.script_text || null,
        script_available: Boolean(entry.script_available || entry.script_text),
        revoice_of: entry.revoice_of || null,
        tts_engine: entry.tts_engine || null,
        voice_clone_name: entry.voice_clone_name || null,
        voice_clone_sample_path: entry.voice_clone_sample_path || null,
        attached_video: entry.attached_video || null,
      } as AudioHistoryEntry;
    });

  if (history.length > 0 && !history.some(entry => entry.selected)) {
    history[history.length - 1].selected = true;
  }

  return history;
};

const normalizeSlideHistory = (slide: any, index: number): VideoSlideHistory => {
  const base = slide && typeof slide === 'object' ? slide : {};
  const slideId = String(base.id || `slide-${index}`);
  const imageVariants: SlideImageVariant[] = toArray<any>(base.image_variants)
    .map((variant, variantIndex) => ({
      id: String(variant.id || `${slideId}-image-${variantIndex}`),
      created_at: variant.created_at,
      selected: Boolean(variant.selected),
      status: variant.status || 'ready',
      image_url: variant.image_url || '',
      image_storage_path: variant.image_storage_path || variant.storage_path || '',
      provider: variant.provider || '',
      description: cleanVisibleImageDescription(variant.description || variant.image_prompt || ''),
      image_prompt: variant.image_prompt || '',
      style: variant.style || base.style || '',
      aspect: variant.aspect || base.aspect || 'landscape',
      image_provider: variant.image_provider || base.image_provider || '',
      image_model: variant.image_model || base.image_model || '',
      image_steps: variant.image_steps ?? base.image_steps ?? null,
    }))
    .filter(variant => Boolean(variant.image_url));

  if (!imageVariants.length && base.image_url) {
    imageVariants.push({
      id: String(base.selected_image_variant_id || `${slideId}-image-current`),
      created_at: base.created_at,
      selected: true,
      status: base.status || 'ready',
      image_url: base.image_url,
      image_storage_path: base.image_storage_path || '',
      provider: base.provider || '',
      description: cleanVisibleImageDescription(base.description || base.image_prompt || ''),
      image_prompt: base.image_prompt || '',
      style: base.style || '',
      aspect: base.aspect || 'landscape',
      image_provider: base.image_provider || '',
      image_model: base.image_model || '',
      image_steps: base.image_steps ?? null,
    });
  }

  const motionVariants: SlideMotionVariant[] = toArray<any>(base.motion_variants)
    .map((variant, variantIndex) => ({
      id: String(variant.id || `${slideId}-motion-${variantIndex}`),
      created_at: variant.created_at,
      selected: Boolean(variant.selected),
      status: variant.status || 'ready',
      motion_video_url: variant.motion_video_url || '',
      motion_video_path: variant.motion_video_path || '',
      motion_provider: variant.motion_provider || '',
    }))
    .filter(variant => Boolean(variant.motion_video_url));

  if (!motionVariants.length && base.motion_video_url) {
    motionVariants.push({
      id: String(base.selected_motion_variant_id || `${slideId}-motion-current`),
      created_at: base.created_at,
      selected: true,
      status: base.motion_status || 'ready',
      motion_video_url: base.motion_video_url,
      motion_video_path: base.motion_video_path || '',
      motion_provider: base.motion_provider || '',
    });
  }

  const selectedImageVariantId = String(base.selected_image_variant_id || imageVariants.find(variant => variant.selected)?.id || imageVariants[0]?.id || '');
  const selectedMotionVariantId = String(base.selected_motion_variant_id || motionVariants.find(variant => variant.selected)?.id || motionVariants[0]?.id || '');

  imageVariants.forEach(variant => {
    variant.selected = variant.id === selectedImageVariantId;
  });
  motionVariants.forEach(variant => {
    variant.selected = variant.id === selectedMotionVariantId;
  });

  const selectedImage = imageVariants.find(variant => variant.selected) || imageVariants[0] || null;
  const selectedMotion = motionVariants.find(variant => variant.selected) || motionVariants[0] || null;

  return {
    id: slideId,
    index,
    status: base.status || selectedImage?.status || 'ready',
    description: cleanVisibleImageDescription(base.description || selectedImage?.description || base.image_prompt || selectedImage?.image_prompt || ''),
    image_prompt: base.image_prompt || selectedImage?.image_prompt || '',
    text: base.text || '',
    provider: selectedImage?.provider || base.provider || '',
    style: selectedImage?.style || base.style || '',
    aspect: selectedImage?.aspect || base.aspect || 'landscape',
    image_provider: selectedImage?.image_provider || base.image_provider || '',
    image_model: selectedImage?.image_model || base.image_model || '',
    image_steps: selectedImage?.image_steps ?? base.image_steps ?? null,
    image_url: selectedImage?.image_url || base.image_url || '',
    image_storage_path: selectedImage?.image_storage_path || base.image_storage_path || '',
    motion_status: selectedMotion?.status || base.motion_status || 'not_requested',
    motion_provider: selectedMotion?.motion_provider || base.motion_provider || '',
    motion_video_url: selectedMotion?.motion_video_url || base.motion_video_url || '',
    motion_video_path: selectedMotion?.motion_video_path || base.motion_video_path || '',
    selected_image_variant_id: selectedImageVariantId || null,
    selected_motion_variant_id: selectedMotionVariantId || null,
    image_variants: imageVariants,
    motion_variants: motionVariants,
  };
};

const normalizeVideoSlides = (value: unknown): VideoSlideHistory[] => toArray<any>(value)
  .filter(entry => entry && typeof entry === 'object')
  .map((slide, index) => normalizeSlideHistory(slide, index));

const getSelectedAudioHistory = (history: AudioHistoryEntry[]) => history.find(entry => entry.selected) || history[history.length - 1] || null;

const getSelectedVideoSlideVariant = (slide: VideoSlideHistory, kind: 'image' | 'motion') => {
  if (kind === 'image') {
    return slide.image_variants.find(variant => variant.id === slide.selected_image_variant_id) || slide.image_variants[0] || null;
  }
  return slide.motion_variants.find(variant => variant.id === slide.selected_motion_variant_id) || slide.motion_variants[0] || null;
};

const StudioSidebar = ({
  notebookId,
  isExpanded,
  onCitationClick
}: StudioSidebarProps) => {
  const [editingNote, setEditingNote] = useState<Note | null>(null);
  const [isCreatingNote, setIsCreatingNote] = useState(false);
  const [audioError, setAudioError] = useState(false);
  const [speakerMode, setSpeakerMode] = useState<'one' | 'two'>('one');
  const [podcastType, setPodcastType] = useState<'narration' | 'conversation' | 'interview'>('narration');
  const [selectedVoice1, setSelectedVoice1] = useState('vivian');
  const [selectedVoice2, setSelectedVoice2] = useState('serena');
  const [voiceCloneName, setVoiceCloneName] = useState('');
  const [voiceCloneFile, setVoiceCloneFile] = useState<File | null>(null);
  const [useFishVoiceClone, setUseFishVoiceClone] = useState(false);
  const [isCreatingVoiceClone, setIsCreatingVoiceClone] = useState(false);
  const [voiceCloneProfiles, setVoiceCloneProfiles] = useState<VoiceCloneProfile[]>(() => loadStoredVoiceClones());
  const voiceCloneFileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedTextModel, setSelectedTextModel] = useState('ani-gemma4-12b:latest');
  const [selectedDuration, setSelectedDuration] = useState('2');
  const [selectedVideoStyle, setSelectedVideoStyle] = useState('illustration');
  const [customVideoStyle, setCustomVideoStyle] = useState('Calligraphy chinoises');
  const [selectedVideoAspect, setSelectedVideoAspect] = useState<'landscape' | 'portrait'>('landscape');
  const [selectedVideoInterval, setSelectedVideoInterval] = useState('30');
  const [selectedImageSteps, setSelectedImageSteps] = useState('32');
  const [selectedImageProvider, setSelectedImageProvider] = useState<'auto' | 'lens' | 'local' | 'fal'>('fal');
  const [selectedFalModel, setSelectedFalModel] = useState<'flux-dev' | 'gpt-image' | 'grok-imagine' | 'nano-banana'>('gpt-image');
  const [selectedSlideAnimationMode, setSelectedSlideAnimationMode] = useState<'still' | 'loop_i2v'>('still');
  const [isAnimatingSlide, setIsAnimatingSlide] = useState(false);
  const [locallyRegeneratingSlides, setLocallyRegeneratingSlides] = useState<Record<number, number>>({});
  const [locallyAnimatingSlides, setLocallyAnimatingSlides] = useState<Record<number, number>>({});
  const [videoAudioSource, setVideoAudioSource] = useState<'generated' | 'upload'>('generated');
  const [importedVideoAudioFile, setImportedVideoAudioFile] = useState<File | null>(null);
  const [currentSlideIndex, setCurrentSlideIndex] = useState(0);
  const [editedSlideDescription, setEditedSlideDescription] = useState('');
  const [isRegeneratingSlide, setIsRegeneratingSlide] = useState(false);
  const [isRemixingVideo, setIsRemixingVideo] = useState(false);
  const [isResettingVideo, setIsResettingVideo] = useState(false);
  const [isResettingAudio, setIsResettingAudio] = useState(false);
  const [previewingVoice, setPreviewingVoice] = useState<string | null>(null);
  const [revoiceDraftEntry, setRevoiceDraftEntry] = useState<AudioHistoryEntry | null>(null);
  const [revoiceDraftText, setRevoiceDraftText] = useState('');
  const [isLoadingRevoiceScript, setIsLoadingRevoiceScript] = useState(false);
  const {
    notes,
    isLoading,
    createNote,
    updateNote,
    deleteNote,
    isCreating,
    isUpdating,
    isDeleting
  } = useNotes(notebookId);
  const {
    notebooks
  } = useNotebooks();
  const {
    sources
  } = useSources(notebookId);
  const {
    generateAudioOverview,
    revoiceAudioOverview,
    refreshAudioUrl,
    autoRefreshIfExpired,
    isGenerating,
    isRevoicing,
    isAutoRefreshing,
    generationStatus,
    checkAudioExpiry
  } = useAudioOverview(notebookId);
  const {
    generateVideoOverview,
    isGeneratingVideo,
    videoGenerationStatus,
    checkVideoExpiry,
    videoProgress,
    resetVideoState
  } = useVideoOverview(notebookId);
  const queryClient = useQueryClient();
  const notebook = notebooks?.find(n => n.id === notebookId);
  const audioHistory = useMemo(() => {
    const history = normalizeAudioHistory((notebook as any)?.audio_overview_history);
    if (history.length > 0 || !notebook?.audio_overview_url) return history;
    return [{
      id: 'legacy-current-audio',
      selected: true,
      created_at: notebook.updated_at || notebook.created_at,
      status: notebook.audio_overview_generation_status || 'completed',
      audio_url: notebook.audio_overview_url,
      audio_url_expires_at: notebook.audio_url_expires_at,
      audio_path: null,
      voice: null,
      speaker_mode: null,
      text_model: null,
      duration_minutes: null,
      attached_video: (notebook as any).video_overview_url || (notebook as any).video_overview_preview_url || ((notebook as any).video_overview_slides || []).length > 0 ? {
        id: 'legacy-current-video',
        video_url: (notebook as any).video_overview_url || null,
        video_url_expires_at: (notebook as any).video_url_expires_at || null,
        preview_url: (notebook as any).video_overview_preview_url || null,
        style: (notebook as any).video_overview_style || null,
        aspect: (notebook as any).video_overview_aspect || null,
        interval_seconds: (notebook as any).video_overview_interval_seconds || null,
        slides: Array.isArray((notebook as any).video_overview_slides) ? (notebook as any).video_overview_slides : [],
        captured_at: notebook.updated_at || notebook.created_at,
      } : null,
    } as AudioHistoryEntry];
  }, [notebook]);
  const selectedAudioHistory = getSelectedAudioHistory(audioHistory);
  const hasValidAudio = notebook?.audio_overview_url && !checkAudioExpiry(notebook.audio_url_expires_at);
  const hasValidVideo = notebook?.video_overview_url && !checkVideoExpiry(notebook.video_url_expires_at);
  const notebookAudioStatus = notebook?.audio_overview_generation_status;
  const audioPending = (notebook as any)?.audio_overview_pending;
  const hasRevoicePending = notebookAudioStatus === 'generating'
    && Boolean(audioPending && typeof audioPending === 'object' && (audioPending as any).revoice_of);
  const hasSelectedCompletedAudio = Boolean(
    selectedAudioHistory?.audio_url &&
    (selectedAudioHistory.status || 'completed') === 'completed'
  );
  const currentStatus = hasRevoicePending
    ? 'generating'
    : notebookAudioStatus === 'generating'
      && notebook?.audio_overview_url
      && hasSelectedCompletedAudio
      ? 'completed'
      : notebookAudioStatus === 'failed' || notebookAudioStatus === 'completed'
        ? notebookAudioStatus
        : generationStatus || notebookAudioStatus;
  const audioIsGenerating = currentStatus === 'generating' || (isGenerating && currentStatus !== 'failed' && currentStatus !== 'completed');
  const audioGenerationUpdatedAt = notebook?.updated_at ? new Date(notebook.updated_at).getTime() : null;
  const audioGenerationAgeMs = audioGenerationUpdatedAt === null ? null : Date.now() - audioGenerationUpdatedAt;
  const isStaleAudioGeneration = notebookAudioStatus === 'generating'
    && audioGenerationUpdatedAt !== null
    && audioGenerationAgeMs !== null
    && audioGenerationAgeMs > 20 * 60 * 1000;
  const currentVideoStatus = videoGenerationStatus || notebook?.video_overview_generation_status;
  const currentVideoProgress = videoProgress || notebook?.video_overview_progress;
  const canGenerateVideo = videoAudioSource === 'upload' ? Boolean(importedVideoAudioFile) : Boolean(hasValidAudio);
  const customStyleForDisplay = (notebook as any)?.video_overview_style === 'custom'
    ? ((notebook as any)?.video_overview_custom_style || 'Style custom')
    : null;
  const notebookVideoSlides = useMemo(() => normalizeVideoSlides((notebook as any)?.video_overview_slides), [notebook]);
  const [optimisticVideoSlides, setOptimisticVideoSlides] = useState<any[] | null>(null);
  useEffect(() => {
    setOptimisticVideoSlides(null);
  }, [(notebook as any)?.video_overview_slides]);
  const videoSlides = optimisticVideoSlides || notebookVideoSlides;
  const currentSlide = videoSlides[currentSlideIndex] || null;
  const markLocalSlidePending = (kind: 'image' | 'motion', index: number, baselineCount: number) => {
    if (kind === 'image') {
      setLocallyRegeneratingSlides(prev => ({ ...prev, [index]: baselineCount }));
    } else {
      setLocallyAnimatingSlides(prev => ({ ...prev, [index]: baselineCount }));
    }
  };
  const clearLocalSlidePending = (kind: 'image' | 'motion', index: number) => {
    const setter = kind === 'image' ? setLocallyRegeneratingSlides : setLocallyAnimatingSlides;
    setter(prev => {
      if (!(index in prev)) return prev;
      const next = { ...prev };
      delete next[index];
      return next;
    });
  };
  const hasLocalRegenerationPending = Object.prototype.hasOwnProperty.call(locallyRegeneratingSlides, currentSlideIndex);
  const hasLocalAnimationPending = Object.prototype.hasOwnProperty.call(locallyAnimatingSlides, currentSlideIndex);
  const currentSlideHasError = Boolean(currentSlide?.error_message || currentSlide?.status === 'regeneration_failed');
  const currentSlideRegenerating = Boolean(currentSlide && !currentSlideHasError && (isRegeneratingSlide || hasLocalRegenerationPending || currentSlide.status === 'pending_regeneration' || currentSlide.status === 'regenerating'));
  const currentSlideAnimating = Boolean(currentSlide && (isAnimatingSlide || hasLocalAnimationPending || currentSlide.motion_status === 'generating'));
  const selectedImageVariant = currentSlide ? getSelectedVideoSlideVariant(currentSlide, 'image') as SlideImageVariant | null : null;
  const selectedMotionVariant = currentSlide ? getSelectedVideoSlideVariant(currentSlide, 'motion') as SlideMotionVariant | null : null;
  const previewUrl = selectedImageVariant?.image_url || currentSlide?.image_url || (notebook as any)?.video_overview_preview_url;
  const canRemixVideo = videoSlides.length > 0 && videoSlides.every((slide: any) => slide?.status === 'ready' && slide?.image_url);
  const hasVideoAssets = Boolean(hasValidVideo || previewUrl || videoSlides.length > 0);
  const videoSettingsLocked = Boolean(hasVideoAssets || isGeneratingVideo || currentVideoStatus === 'generating');
  
  // Check if at least one source has been successfully processed
  const hasProcessedSource = sources?.some(source => source.processing_status === 'completed') || false;

  // Recover from orphaned audio generations. Edge function/webhook can mark the
  // notebook as generating, then the downstream n8n/TTS chain may die without a
  // final realtime update. On reload that DB flag keeps the Studio controls
  // disabled forever, so fail it open after a conservative timeout. If a previous
  // completed audio URL/history exists, keep it usable and restore completed.
  useEffect(() => {
    if (!notebookId || !isStaleAudioGeneration) return;
    let cancelled = false;
    (async () => {
      const nextStatus = notebook?.audio_overview_url && hasSelectedCompletedAudio ? 'completed' : 'failed';
      const { error } = await supabase
        .from('notebooks')
        .update({ audio_overview_generation_status: nextStatus, audio_overview_pending: null } as any)
        .eq('id', notebookId)
        .eq('audio_overview_generation_status', 'generating');
      if (cancelled) return;
      if (error) {
        console.error('Failed to clear stale audio generation state', error);
        return;
      }
      setAudioError(nextStatus === 'failed');
      await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
    })();
    return () => {
      cancelled = true;
    };
  }, [notebookId, isStaleAudioGeneration, notebook?.audio_overview_url, hasSelectedCompletedAudio, queryClient]);

  // Auto-refresh expired URLs
  useEffect(() => {
    if (!notebookId || !notebook?.audio_overview_url) return;
    
    const checkAndRefresh = async () => {
      if (checkAudioExpiry(notebook.audio_url_expires_at)) {
        console.log('Detected expired audio URL, initiating auto-refresh...');
        await autoRefreshIfExpired(notebookId, notebook.audio_url_expires_at);
      }
    };

    // Check immediately
    checkAndRefresh();

    // Set up periodic check every 5 minutes
    const interval = setInterval(checkAndRefresh, 5 * 60 * 1000);

    return () => clearInterval(interval);
  }, [notebookId, notebook?.audio_overview_url, notebook?.audio_url_expires_at, autoRefreshIfExpired, checkAudioExpiry]);

  useEffect(() => {
    if (currentSlideIndex >= videoSlides.length && videoSlides.length > 0) {
      setCurrentSlideIndex(videoSlides.length - 1);
    }
  }, [currentSlideIndex, videoSlides.length]);

  useEffect(() => {
    setEditedSlideDescription(currentSlide?.description || '');
  }, [currentSlide?.description, currentSlideIndex]);

  useEffect(() => {
    if (!currentSlide) return;
    if (currentSlide.style) {
      if (String(currentSlide.style).startsWith('custom:')) {
        setSelectedVideoStyle('custom');
        setCustomVideoStyle(String(currentSlide.style).slice('custom:'.length));
      } else {
        setSelectedVideoStyle(currentSlide.style);
      }
    }
    if (currentSlide.aspect && ['landscape', 'portrait'].includes(currentSlide.aspect)) {
      setSelectedVideoAspect(currentSlide.aspect as 'landscape' | 'portrait');
    }
    if (currentSlide.image_provider && ['auto', 'lens', 'local', 'fal'].includes(currentSlide.image_provider)) {
      setSelectedImageProvider(currentSlide.image_provider as 'auto' | 'lens' | 'local' | 'fal');
    }
    if (currentSlide.image_model && ['flux-dev', 'gpt-image', 'grok-imagine', 'nano-banana'].includes(currentSlide.image_model)) {
      setSelectedFalModel(currentSlide.image_model as 'flux-dev' | 'gpt-image' | 'grok-imagine' | 'nano-banana');
    }
    if (currentSlide.image_steps) {
      setSelectedImageSteps(String(currentSlide.image_steps));
    }
  }, [currentSlideIndex, currentSlide?.style, currentSlide?.aspect, currentSlide?.image_provider, currentSlide?.image_model, currentSlide?.image_steps]);

  useEffect(() => {
    setLocallyRegeneratingSlides(prev => {
      const entries = Object.entries(prev);
      if (!entries.length) return prev;
      const next = { ...prev };
      entries.forEach(([indexKey, baselineCount]) => {
        const index = Number(indexKey);
        const slide = notebookVideoSlides[index];
        const count = Array.isArray(slide?.image_variants) ? slide.image_variants.length : 0;
        if (slide && (count > Number(baselineCount) || slide.status === 'regeneration_failed' || slide.error_message)) delete next[index];
      });
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
    setLocallyAnimatingSlides(prev => {
      const entries = Object.entries(prev);
      if (!entries.length) return prev;
      const next = { ...prev };
      entries.forEach(([indexKey, baselineCount]) => {
        const index = Number(indexKey);
        const slide = notebookVideoSlides[index];
        const count = Array.isArray(slide?.motion_variants) ? slide.motion_variants.length : 0;
        if (slide && (count > Number(baselineCount) || ['failed', 'upload_failed'].includes(String(slide.motion_status || '')))) delete next[index];
      });
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [notebookVideoSlides]);

  useEffect(() => {
    const videoGenerationActive = currentVideoStatus === 'generating' || isGeneratingVideo || isRemixingVideo;
    const hasPendingSlide = videoSlides.some((slide: any) =>
      !slide?.error_message && (
        slide?.status === 'pending_regeneration' ||
        slide?.status === 'regenerating' ||
        slide?.motion_status === 'generating'
      )
    ) || Object.keys(locallyRegeneratingSlides).length > 0 || Object.keys(locallyAnimatingSlides).length > 0;
    if (!notebookId || (!videoGenerationActive && !hasPendingSlide)) return;
    const refetchVideoNotebook = () => {
      queryClient.invalidateQueries({ queryKey: ['notebooks'] });
      queryClient.invalidateQueries({ queryKey: ['notebook', notebookId] });
      queryClient.refetchQueries({ queryKey: ['notebooks'], type: 'active' });
      queryClient.refetchQueries({ queryKey: ['notebook', notebookId], type: 'active' });
    };
    refetchVideoNotebook();
    const interval = setInterval(refetchVideoNotebook, 3000);
    return () => clearInterval(interval);
  }, [notebookId, currentVideoStatus, isGeneratingVideo, isRemixingVideo, videoSlides, locallyRegeneratingSlides, locallyAnimatingSlides, queryClient]);

  useEffect(() => {
    if (!notebookId || !hasRevoicePending) return;
    const refetchRevoiceNotebook = () => {
      queryClient.invalidateQueries({ queryKey: ['notebooks'] });
      queryClient.invalidateQueries({ queryKey: ['notebook', notebookId] });
      queryClient.refetchQueries({ queryKey: ['notebooks'], type: 'active' });
      queryClient.refetchQueries({ queryKey: ['notebook', notebookId], type: 'active' });
    };
    refetchRevoiceNotebook();
    const interval = setInterval(refetchRevoiceNotebook, 3000);
    return () => clearInterval(interval);
  }, [notebookId, hasRevoicePending, queryClient]);

  const handleRegenerateCurrentSlide = async () => {
    if (!notebookId || !currentSlide) return;
    const targetIndex = currentSlideIndex;
    setIsRegeneratingSlide(true);
    markLocalSlidePending('image', targetIndex, currentSlide.image_variants?.length || 0);
    setOptimisticVideoSlides(videoSlides.map((slide, index) => index === targetIndex ? { ...slide, status: 'regenerating' } : slide));
    try {
      const res = await fetch('/video-api/v1/video/regenerate-slide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notebook_id: notebookId,
          index: targetIndex,
          description: editedSlideDescription,
          style: selectedVideoStyle === 'custom' ? `custom:${customVideoStyle.trim()}` : selectedVideoStyle || notebook?.video_overview_style || 'illustration',
          custom_style_prompt: selectedVideoStyle === 'custom' ? customVideoStyle.trim() : '',
          aspect: selectedVideoAspect || notebook?.video_overview_aspect || 'landscape',
          image_steps: Number(selectedImageSteps),
          image_provider: selectedImageProvider,
          image_model: selectedFalModel,
          slides: videoSlides,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
    } catch (error) {
      clearLocalSlidePending('image', targetIndex);
      setOptimisticVideoSlides(null);
      console.error('Slide regeneration failed', error);
      alert('Impossible de régénérer cette image.');
    } finally {
      setIsRegeneratingSlide(false);
    }
  };

  const handleAnimateCurrentSlide = async () => {
    if (!notebookId || !currentSlide?.image_url) return;
    const targetIndex = currentSlideIndex;
    setIsAnimatingSlide(true);
    markLocalSlidePending('motion', targetIndex, currentSlide.motion_variants?.length || 0);
    setOptimisticVideoSlides(videoSlides.map((slide, index) => index === targetIndex ? { ...slide, motion_status: 'generating' } : slide));
    try {
      const res = await fetch('/video-api/v1/video/animate-slide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notebook_id: notebookId,
          index: targetIndex,
          description: editedSlideDescription || currentSlide.description || currentSlide.text || '',
          aspect: selectedVideoAspect || notebook?.video_overview_aspect || 'landscape',
          slides: videoSlides,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
    } catch (error) {
      clearLocalSlidePending('motion', targetIndex);
      setOptimisticVideoSlides(null);
      console.error('Slide animation failed', error);
      alert('Impossible de créer la vidéo courte pour cette image.');
    } finally {
      setIsAnimatingSlide(false);
    }
  };

  const handleResetVideoGeneration = async (destructive: boolean) => {
    if (!notebookId) return;
    const isCancelling = currentVideoStatus === 'generating' || isGeneratingVideo;
    if (destructive && !window.confirm('Effacer toutes les images générées et la vidéo de ce carnet ?')) return;
    setIsResettingVideo(true);
    try {
      const res = await fetch(`/video-api/v1/video/${isCancelling && !destructive ? 'cancel' : 'reset'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notebook_id: notebookId, slides: videoSlides, destructive }),
      });
      if (!res.ok) throw new Error(await res.text());
      resetVideoState();
      await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
    } catch (error) {
      console.error(isCancelling ? 'Video cancel failed' : 'Video reset failed', error);
      alert(isCancelling ? 'Impossible d’annuler la génération vidéo.' : 'Impossible de réinitialiser la génération vidéo.');
    } finally {
      setIsResettingVideo(false);
    }
  };

  const handleDownloadVideo = async () => {
    if (!notebook?.video_overview_url) return;
    try {
      const response = await fetch(notebook.video_overview_url);
      if (!response.ok) throw new Error(await response.text());
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const safeTitle = (notebook.title || 'insightslm-video').replace(/[^a-z0-9-_]+/gi, '-').replace(/^-+|-+$/g, '') || 'insightslm-video';
      link.href = url;
      link.download = `${safeTitle}.mp4`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Video download failed', error);
      alert('Impossible de sauvegarder la vidéo.');
    }
  };

  const handleRemixVideo = async () => {
    if (!notebookId || !canRemixVideo) return;
    setIsRemixingVideo(true);
    try {
      const res = await fetch('/video-api/v1/video/remix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notebook_id: notebookId,
          style: selectedVideoStyle === 'custom' ? `custom:${customVideoStyle.trim()}` : selectedVideoStyle || notebook?.video_overview_style || 'illustration',
          custom_style_prompt: selectedVideoStyle === 'custom' ? customVideoStyle.trim() : '',
          aspect: selectedVideoAspect || notebook?.video_overview_aspect || 'landscape',
          interval_seconds: Number(selectedVideoInterval || notebook?.video_overview_interval_seconds || 30),
          audio_history_id: selectedAudioHistory?.id || '',
          source_audio_history_id: selectedAudioHistory?.id || '',
          audio_path: selectedAudioHistory?.audio_path || '',
          audio_url: selectedAudioHistory?.audio_url || notebook?.audio_overview_url || '',
          slides: videoSlides,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
    } catch (error) {
      console.error('Video remix failed', error);
      alert('Impossible de remixer la vidéo.');
    } finally {
      setIsRemixingVideo(false);
    }
  };

  const handleCreateNote = () => {
    setIsCreatingNote(true);
    setEditingNote(null);
  };

  const handleEditNote = (note: Note) => {
    console.log('StudioSidebar: Opening note', {
      noteId: note.id,
      sourceType: note.source_type
    });
    setEditingNote(note);
    setIsCreatingNote(false);
  };

  const handleSaveNote = (title: string, content: string) => {
    if (editingNote) {
      // Only allow updating user notes, not AI responses
      if (editingNote.source_type === 'user') {
        updateNote({
          id: editingNote.id,
          title,
          content
        });
      }
    } else {
      createNote({
        title,
        content,
        source_type: 'user'
      });
    }
    setEditingNote(null);
    setIsCreatingNote(false);
  };

  const handleDeleteNote = () => {
    if (editingNote) {
      deleteNote(editingNote.id);
      setEditingNote(null);
    }
  };

  const handleCancel = () => {
    setEditingNote(null);
    setIsCreatingNote(false);
  };

  const baseVoiceOptions = [
    { value: 'vivian', label: 'Vivian' },
    { value: 'serena', label: 'Serena' },
    { value: 'ryan', label: 'Ryan' },
    { value: 'aiden', label: 'Aiden' },
    { value: 'uncle_fu', label: 'Uncle Fu' },
    { value: 'ono_anna', label: 'Ono Anna' },
    { value: 'sohee', label: 'Sohee' },
    { value: 'eric', label: 'Eric' },
    { value: 'dylan', label: 'Dylan' },
  ];

  const voiceOptions = [
    ...baseVoiceOptions,
    ...voiceCloneProfiles.map(profile => ({ value: `clone:${profile.id}`, label: `Clone · ${profile.name}` })),
    { value: 'voice-cloning', label: 'Voice cloning…' },
  ];

  const durationOptions = [
    { value: '2', label: 'Court (~2 min)' },
    { value: '3', label: '3 min' },
    { value: '5', label: '5 min' },
    { value: '12', label: '12 min' },
  ];

  const getCloneProfileByVoice = (voice?: string | null) => {
    if (!voice?.startsWith('clone:')) return null;
    const cloneId = voice.slice('clone:'.length);
    return voiceCloneProfiles.find(profile => profile.id === cloneId) || null;
  };

  const getVoiceLabel = (voice?: string | null) => {
    if (!voice) return null;
    if (voice.startsWith('clone:')) {
      const profile = getCloneProfileByVoice(voice);
      return profile?.name ? `Clone · ${profile.name}` : 'Voix clonée';
    }
    return voiceOptions.find(option => option.value === voice)?.label || voice;
  };

  const getAudioHistoryLabel = (entry: AudioHistoryEntry) => {
    const voice1 = getVoiceLabel(entry.speaker_1_voice || entry.voice);
    const podcastTypeLabel = (entry as any).podcast_type === 'interview' ? 'Interview · ' : (entry as any).podcast_type === 'conversation' || entry.speaker_mode === 'two' ? 'Conversation · ' : '';
    const voice2 = entry.speaker_mode === 'two' ? getVoiceLabel(entry.speaker_2_voice) : null;
    const cloneLabel = ['qwen-tts-clone', 'f5-tts', 'xtts-v2'].includes((entry as any).tts_engine) || (entry as any).voice_clone_name
      ? `Clone · ${(entry as any).voice_clone_name || 'voix clonée'}`
      : null;
    const voices = cloneLabel || (voice2 && voice2 !== voice1 ? `${voice1 || 'Voix 1'} + ${voice2}` : voice1 || 'Voix inconnue');
    return `${podcastTypeLabel}${voices}${entry.duration_minutes ? ` · ${entry.duration_minutes} min` : ''}`;
  };

  const textModelOptions = [
    { value: 'ani-gemma4-12b:latest', label: 'Ani Gemma 4 12B — défaut conseillé' },
    { value: 'ani-gemma4-30b:latest', label: 'Ani Gemma 4 30B — qualité, plus lent' },
    { value: 'qwen3:8b-q4_K_M', label: 'Qwen3 8B — rapide' },
    { value: 'gemma4-uncensored:latest', label: 'Gemma 4 historique — lourd/lent' },
    { value: 'qwythos:9b-q4', label: 'Qwythos 9B' },
    { value: 'qwen3.6-uncensored-tools:latest', label: 'Qwen 3.6 tools — long contexte' },
    { value: 'brianmatzelle/qwen3-coder-heretic:30b', label: 'Qwen3 Coder 30B — lourd' },
  ];

  const videoStyleOptions = [
    { value: 'illustration', label: 'Illustration éditoriale' },
    { value: 'realistic', label: 'Réaliste' },
    { value: 'manga', label: 'Manga' },
    { value: 'bd_franco_belge', label: 'BD franco-belge' },
    { value: 'comics', label: 'Comics' },
    { value: 'noir', label: 'Roman graphique noir' },
    { value: 'watercolor', label: 'Aquarelle' },
    { value: 'minimal', label: 'Minimaliste' },
    { value: 'custom', label: 'Style custom' },
  ];

  const videoAspectOptions = [
    { value: 'landscape', label: 'Paysage 16:9' },
    { value: 'portrait', label: 'Portrait TikTok 9:16' },
  ];

  const videoIntervalOptions = [
    { value: '10', label: 'Toutes les 10 s' },
    { value: '20', label: 'Toutes les 20 s' },
    { value: '30', label: 'Toutes les 30 s' },
  ];

  const imageStepOptions = [
    { value: '20', label: '20 steps' },
    { value: '32', label: '32 steps' },
    { value: '40', label: '40 steps' },
  ];

  const imageProviderOptions = [
    { value: 'local', label: 'Local Flux2 Klein' },
    { value: 'fal', label: 'FAL.ai' },
    { value: 'auto', label: 'Auto (Flux2 → FAL)' },
    { value: 'lens', label: 'Local Lens — expérimental' },
  ];

  const falModelOptions = [
    { value: 'gpt-image', label: 'GPT Image (~$0.04/image)' },
    { value: 'grok-imagine', label: 'Grok Imagine (~$0.03/image)' },
    { value: 'flux-dev', label: 'FLUX Dev (~$0.025/image)' },
    { value: 'nano-banana', label: 'Nano Banana (~$0.04/image)' },
  ];

  const slideAnimationOptions = [
    { value: 'still', label: 'Image fixe' },
    { value: 'loop_i2v', label: 'Image→vidéo FAL 5s (~$0.28/image animée)' },
  ];

  const selectedCloneVoice = [selectedVoice1, selectedVoice2].find(voice => voice.startsWith('clone:'));
  const selectedCloneProfile = getCloneProfileByVoice(selectedCloneVoice || null);
  const getVoiceClonePayloadForVoices = (voice1: string, voice2?: string | null) => {
    const cloneVoices = [voice1, voice2].filter((voice): voice is string => Boolean(voice?.startsWith('clone:')));
    const uniqueCloneVoices = Array.from(new Set(cloneVoices));
    if (uniqueCloneVoices.length > 1) {
      return { error: 'Une seule voix clonée à la fois est supportée pour Revoice.' as const, payload: undefined };
    }
    const profile = getCloneProfileByVoice(uniqueCloneVoices[0] || null);
    if (uniqueCloneVoices.length === 1 && !profile) {
      return { error: 'Profil de voix clonée introuvable. Recrée la voix clonée.' as const, payload: undefined };
    }
    return {
      error: null,
      payload: profile ? {
        engine: profile.engine || inferCloneEngine(profile),
        name: profile.name,
        samplePath: profile.samplePath,
      } : undefined,
    };
  };

  useEffect(() => {
    if (podcastType !== 'narration' && selectedVoice2 === selectedVoice1 && selectedVoice1 !== 'voice-cloning') {
      const fallback = voiceOptions.find(voice => voice.value !== selectedVoice1)?.value;
      if (fallback) setSelectedVoice2(fallback);
    }
  }, [podcastType, selectedVoice1, selectedVoice2]);

  useEffect(() => {
    if ((selectedVoice1.startsWith('clone:') || selectedVoice2.startsWith('clone:') || selectedVoice1 === 'voice-cloning' || selectedVoice2 === 'voice-cloning') && selectedDuration === '12') {
      setSelectedDuration('5');
    }
  }, [selectedVoice1, selectedVoice2, selectedDuration]);

  const handleCreateVoiceClone = async () => {
    if (!voiceCloneName.trim()) {
      alert('Donne un nom à la voix clonée.');
      return;
    }
    if (!voiceCloneFile) {
      alert('Importe un fichier audio WAV, MP3, M4A, OGG ou FLAC.');
      return;
    }
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user) {
      alert('Utilisateur non authentifié.');
      return;
    }
    setIsCreatingVoiceClone(true);
    try {
      const cloneName = voiceCloneName.trim();
      const safeName = slugifyCloneName(cloneName);
      const ext = (voiceCloneFile.name.split('.').pop() || 'wav').toLowerCase();
      const id = safeName;
      const samplePath = `${authData.user.id}/voice-clones/${id}/sample.${ext}`;
      const { error: uploadError } = await supabase.storage.from('audio').upload(samplePath, voiceCloneFile, {
        cacheControl: '3600',
        upsert: true,
        contentType: voiceCloneFile.type || 'audio/wav',
      });
      if (uploadError) throw uploadError;
      const profile: VoiceCloneProfile = {
        id,
        name: cloneName,
        samplePath,
        fileName: voiceCloneFile.name,
        engine: useFishVoiceClone ? 'fish-speech-local' : 'qwen-tts-clone',
        userId: authData.user.id,
        updatedAt: new Date().toISOString(),
      };
      const sameName = normalizeCloneName(cloneName);
      const nextProfiles = [
        profile,
        ...voiceCloneProfiles.filter(existing => normalizeCloneName(existing.name) !== sameName && existing.id !== id),
      ];
      setVoiceCloneProfiles(nextProfiles);
      saveStoredVoiceClones(nextProfiles);
      if (selectedVoice1 === 'voice-cloning' || getCloneProfileByVoice(selectedVoice1)?.id === id) setSelectedVoice1(`clone:${id}`);
      if (selectedVoice2 === 'voice-cloning' || getCloneProfileByVoice(selectedVoice2)?.id === id) setSelectedVoice2(`clone:${id}`);
      setVoiceCloneName(cloneName);
      setVoiceCloneFile(null);
      if (voiceCloneFileInputRef.current) voiceCloneFileInputRef.current.value = '';
    } catch (error) {
      console.error('Voice clone creation failed', error);
      alert('Impossible de créer cette voix clonée.');
    } finally {
      setIsCreatingVoiceClone(false);
    }
  };

  const handleGénérerAudio = () => {
    if (selectedVoice1 === 'voice-cloning' || selectedVoice2 === 'voice-cloning') {
      alert('Clique d’abord sur Create pour créer la voix clonée.');
      return;
    }
    if ((selectedVoice1.startsWith('clone:') || selectedVoice2.startsWith('clone:')) && !selectedCloneProfile) {
      alert('Profil de voix clonée introuvable. Recrée la voix clonée.');
      return;
    }
    if (notebookId) {
      generateAudioOverview({
        notebookId,
        speakerMode: podcastType === 'narration' ? 'one' : 'two',
        podcastType,
        speaker1Voice: selectedVoice1,
        speaker2Voice: selectedVoice2,
        textModel: selectedTextModel,
        durationMinutes: Number(selectedDuration),
        voiceClone: selectedCloneProfile ? {
          engine: selectedCloneProfile.engine || inferCloneEngine(selectedCloneProfile),
          name: selectedCloneProfile.name,
          samplePath: selectedCloneProfile.samplePath,
        } : undefined
      });
      setAudioError(false);
    }
  };

  const getEntryPodcastType = (entry: AudioHistoryEntry) => ['narration', 'conversation', 'interview'].includes(String(entry.podcast_type || ''))
    ? entry.podcast_type as 'narration' | 'conversation' | 'interview'
    : entry.speaker_mode === 'two'
      ? 'conversation'
      : 'narration';

  const startRevoiceAudioHistoryEntry = (entry: AudioHistoryEntry, editedScriptText?: string, askConfirmation = true) => {
    if (!notebookId) return;
    const scriptOverride = editedScriptText?.trim();
    if (!scriptOverride && !entry.script_available && !entry.script_text?.trim()) {
      alert('Revoice indisponible pour cet ancien audio : le script parlé n’a pas été stocké. Régénère une fois cet audio, puis Revoice sera disponible.');
      return;
    }
    if (selectedVoice1 === 'voice-cloning' || selectedVoice2 === 'voice-cloning') {
      alert('Clique d’abord sur Create pour créer la voix clonée.');
      return;
    }
    const entryPodcastType = getEntryPodcastType(entry);
    const speaker1Voice = selectedVoice1;
    const speaker2Voice = entryPodcastType === 'narration' ? selectedVoice1 : selectedVoice2;
    const clone = getVoiceClonePayloadForVoices(speaker1Voice, speaker2Voice);
    if (clone.error) {
      alert(clone.error);
      return;
    }
    if (askConfirmation) {
      const ok = window.confirm(
        entryPodcastType === 'narration'
          ? `Revoice cet audio en ${getVoiceLabel(speaker1Voice) || speaker1Voice} sans réécrire le script ?`
          : `Revoice cet audio en ${getVoiceLabel(speaker1Voice) || speaker1Voice} + ${getVoiceLabel(speaker2Voice) || speaker2Voice} sans réécrire le script ?`
      );
      if (!ok) return;
    }
    revoiceAudioOverview({
      notebookId,
      audioHistoryId: entry.id,
      podcastType: entryPodcastType,
      voice: speaker1Voice,
      speaker1Voice,
      speaker2Voice,
      scriptText: scriptOverride || undefined,
      voiceClone: clone.payload,
    });
    setRevoiceDraftEntry(null);
    setRevoiceDraftText('');
    setAudioError(false);
  };

  const handleRevoiceAudioHistoryEntry = (entry: AudioHistoryEntry) => {
    startRevoiceAudioHistoryEntry(entry, undefined, true);
  };

  const handleEditRevoiceAudioHistoryEntry = async (entry: AudioHistoryEntry) => {
    if (!notebookId) return;
    if (!entry.script_available && !entry.script_text?.trim()) {
      alert('Revoice indisponible pour cet ancien audio : le script parlé n’a pas été stocké. Régénère une fois cet audio, puis Revoice sera disponible.');
      return;
    }
    setRevoiceDraftEntry(entry);
    setRevoiceDraftText(entry.script_text || '');
    setIsLoadingRevoiceScript(true);
    try {
      const { data, error } = await supabase.functions.invoke('revoice-audio-overview', {
        body: {
          action: 'get-script',
          notebookId,
          audioHistoryId: entry.id,
        },
      });
      if (error) throw error;
      const scriptText = String((data as any)?.scriptText || '').trim();
      if (!scriptText) throw new Error('Script vide ou indisponible.');
      setRevoiceDraftText(scriptText);
    } catch (error) {
      console.error('Failed to load revoice script', error);
      setRevoiceDraftEntry(null);
      setRevoiceDraftText('');
      alert('Impossible de charger le texte de cet audio.');
    } finally {
      setIsLoadingRevoiceScript(false);
    }
  };

  const handleSubmitEditedRevoice = () => {
    if (!revoiceDraftEntry) return;
    const text = revoiceDraftText.trim();
    if (!text) {
      alert('Le texte Revoice ne peut pas être vide.');
      return;
    }
    startRevoiceAudioHistoryEntry(revoiceDraftEntry, text, false);
  };

  const handlePreviewVoice = async (voice: string) => {
    if (voice === 'voice-cloning') {
      alert('Crée d’abord la voix clonée.');
      return;
    }
    if (voice.startsWith('clone:')) {
      alert(`Preview de voix clonée non encore câblée ici. Génération utilisera ${getCloneProfileByVoice(voice)?.engine === 'fish-speech-local' ? 'Fish Audio local' : 'Qwen clone'}.`);
      return;
    }
    setPreviewingVoice(voice);
    try {
      const res = await fetch('/tts-api/v1/audio/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen-tts',
          input: 'Bonjour, voici un aperçu de cette voix.',
          voice,
          response_format: 'wav',
          max_new_tokens: 256,
          temperature: 0.15,
          top_p: 0.8,
          seed: 42,
        }),
      });
      if (!res.ok) throw new Error(await res.text());

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      audio.onerror = () => URL.revokeObjectURL(url);
      await audio.play();
    } catch (error) {
      console.error('Voice preview failed', error);
      alert('Impossible de prévisualiser cette voix.');
    } finally {
      setPreviewingVoice(null);
    }
  };

  const handleGénérerVideo = () => {
    if (notebookId) {
      generateVideoOverview({
        notebookId,
        style: selectedVideoStyle,
        customStylePrompt: selectedVideoStyle === 'custom' ? customVideoStyle.trim() : undefined,
        aspect: selectedVideoAspect,
        intervalSeconds: Number(selectedVideoInterval),
        imageSteps: Number(selectedImageSteps),
        imageProvider: selectedImageProvider,
        imageModel: selectedFalModel,
        slideAnimationMode: selectedSlideAnimationMode,
        audioSource: videoAudioSource,
        audioHistoryId: videoAudioSource === 'generated' ? selectedAudioHistory?.id || undefined : undefined,
        importedAudioFile: importedVideoAudioFile
      });
    }
  };

  const handleImportedVideoAudioChange = (event: ChangeEvent<HTMLInputElement>) => {
    setImportedVideoAudioFile(event.target.files?.[0] || null);
  };

  const handleAudioError = () => {
    setAudioError(true);
  };

  const handleAudioRéessayer = () => {
    setAudioError(false);
    if (notebookId) {
      refreshAudioUrl(notebookId);
    }
  };

  const handleResetAudioGeneration = async () => {
    if (!notebookId) return;
    const isCancelling = notebookAudioStatus === 'generating' || audioIsGenerating;
    const ok = window.confirm(
      isCancelling
        ? 'Annuler la génération audio en cours et débloquer la page ? Le job n8n/TTS en cours peut échouer côté serveur, mais la page sera remise dans un état réessayable.'
        : 'Réinitialiser l’état de génération audio ?'
    );
    if (!ok) return;

    setIsResettingAudio(true);
    try {
      if (isCancelling) {
        try {
          const res = await fetch('/video-api/v1/audio/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ notebook_id: notebookId }),
          });
          if (!res.ok) {
            console.warn('Audio cancel endpoint failed; falling back to DB reset', await res.text());
          }
        } catch (error) {
          console.warn('Audio cancel endpoint unavailable; falling back to DB reset', error);
        }
      }
      const nextStatus = notebook?.audio_overview_url || hasSelectedCompletedAudio ? 'completed' : 'failed';
      const patch: Record<string, unknown> = {
        audio_overview_generation_status: nextStatus,
        audio_overview_pending: null,
      };
      const { error } = await supabase
        .from('notebooks')
        .update(patch as any)
        .eq('id', notebookId);
      if (error) {
        console.error('Audio generation reset failed', error);
        alert('Impossible de réinitialiser la génération audio.');
        return;
      }
      setAudioError(nextStatus === 'failed');
      await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
    } finally {
      setIsResettingAudio(false);
    }
  };

  const handleAudioDeleted = () => {
    // Refresh the notebooks data to update the UI
    if (notebookId) {
      queryClient.invalidateQueries({
        queryKey: ['notebooks']
      });
    }
    setAudioError(false);
  };

  const handleDeleteAudioHistoryEntry = async (audioId: string) => {
    if (!notebookId || !notebook) return;
    const entryToDelete = audioHistory.find(entry => entry.id === audioId);
    if (!entryToDelete) return;
    const ok = window.confirm('Supprimer cet audio de l’historique ?');
    if (!ok) return;
    const remainingHistory = audioHistory.filter(entry => entry.id !== audioId);
    const nextSelected = remainingHistory[remainingHistory.length - 1] || null;
    const updatedHistory = remainingHistory.map(entry => ({
      ...entry,
      selected: Boolean(nextSelected && entry.id === nextSelected.id),
    }));
    const patch: Record<string, unknown> = {
      audio_overview_history: updatedHistory,
      audio_overview_url: nextSelected?.audio_url || null,
      audio_url_expires_at: nextSelected?.audio_url_expires_at || null,
      audio_overview_generation_status: nextSelected ? (nextSelected.status || 'completed') : null,
    };
    if (nextSelected?.attached_video?.video_url) {
      patch.video_overview_url = nextSelected.attached_video.video_url;
      patch.video_url_expires_at = nextSelected.attached_video.video_url_expires_at || null;
      patch.video_overview_preview_url = nextSelected.attached_video.preview_url || null;
      patch.video_overview_style = nextSelected.attached_video.style || null;
      patch.video_overview_aspect = nextSelected.attached_video.aspect || null;
      patch.video_overview_interval_seconds = nextSelected.attached_video.interval_seconds || null;
      patch.video_overview_generation_status = 'completed';
      if (Array.isArray(nextSelected.attached_video.slides)) {
        patch.video_overview_slides = nextSelected.attached_video.slides;
      }
    }
    const { error } = await supabase.from('notebooks').update(patch as any).eq('id', notebookId);
    if (error) {
      console.error('Audio history deletion failed', error);
      alert('Impossible de supprimer cet audio de l’historique.');
      return;
    }
    setAudioError(false);
    await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
  };

  const handleDeleteSelectedAudio = async () => {
    if (!selectedAudioHistory) return;
    await handleDeleteAudioHistoryEntry(selectedAudioHistory.id);
  };

  const handleUrlRefresh = (notebookId: string) => {
    refreshAudioUrl(notebookId);
  };

  const handleSelectAudioHistory = async (audioId: string) => {
    if (!notebookId || !notebook) return;
    const selected = audioHistory.find(entry => entry.id === audioId);
    if (!selected) return;
    const selectedPodcastType = ['narration', 'conversation', 'interview'].includes(String(selected.podcast_type || ''))
      ? selected.podcast_type as 'narration' | 'conversation' | 'interview'
      : selected.speaker_mode === 'two'
        ? 'conversation'
        : 'narration';
    setPodcastType(selectedPodcastType);
    setSpeakerMode(selectedPodcastType === 'narration' ? 'one' : 'two');
    if (selected.speaker_1_voice && selected.speaker_1_voice !== 'voice-cloning') setSelectedVoice1(selected.speaker_1_voice);
    if (selected.speaker_2_voice && selected.speaker_2_voice !== 'voice-cloning') setSelectedVoice2(selected.speaker_2_voice);
    if (selected.duration_minutes) setSelectedDuration(String(selected.duration_minutes));
    const updatedHistory = audioHistory.map(entry => ({ ...entry, selected: entry.id === audioId }));
    const patch: Record<string, unknown> = {
      audio_overview_history: updatedHistory,
      audio_overview_url: selected.audio_url || notebook.audio_overview_url,
      audio_url_expires_at: selected.audio_url_expires_at || notebook.audio_url_expires_at,
      audio_overview_generation_status: selected.status || 'completed',
    };
    if (selected.attached_video?.video_url) {
      patch.video_overview_url = selected.attached_video.video_url;
      patch.video_url_expires_at = selected.attached_video.video_url_expires_at || null;
      patch.video_overview_preview_url = selected.attached_video.preview_url || (notebook as any).video_overview_preview_url || null;
      patch.video_overview_style = selected.attached_video.style || notebook.video_overview_style || null;
      patch.video_overview_aspect = selected.attached_video.aspect || notebook.video_overview_aspect || null;
      patch.video_overview_interval_seconds = selected.attached_video.interval_seconds || notebook.video_overview_interval_seconds || null;
      patch.video_overview_generation_status = 'completed';
      if (Array.isArray(selected.attached_video.slides)) {
        patch.video_overview_slides = selected.attached_video.slides;
      }
    }
    const { error } = await supabase.from('notebooks').update(patch as any).eq('id', notebookId);
    if (error) {
      console.error('Audio history selection failed', error);
      alert('Impossible de sélectionner cet audio.');
      return;
    }
    setAudioError(false);
    await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
  };

  const handleSelectSlideVariant = async (kind: 'image' | 'motion', variantId: string) => {
    if (!notebookId || !currentSlide) return;
    const targetIndex = currentSlideIndex;
    const updatedSlides = videoSlides.map((slide, index) => {
      if (index !== targetIndex) return slide;
      const imageVariants = slide.image_variants.map(variant => ({ ...variant, selected: kind === 'image' ? variant.id === variantId : variant.selected }));
      const motionVariants = slide.motion_variants.map(variant => ({ ...variant, selected: kind === 'motion' ? variant.id === variantId : variant.selected }));
      const selectedImage = imageVariants.find(variant => variant.selected) || imageVariants[0] || null;
      const selectedMotion = motionVariants.find(variant => variant.selected) || motionVariants[0] || null;
      return {
        ...slide,
        image_variants: imageVariants,
        motion_variants: motionVariants,
        selected_image_variant_id: selectedImage?.id || null,
        selected_motion_variant_id: selectedMotion?.id || null,
        image_url: selectedImage?.image_url || slide.image_url || '',
        image_storage_path: selectedImage?.image_storage_path || slide.image_storage_path || '',
        description: selectedImage?.description || slide.description || '',
        provider: selectedImage?.provider || slide.provider || '',
        style: selectedImage?.style || slide.style || '',
        aspect: selectedImage?.aspect || slide.aspect || 'landscape',
        image_provider: selectedImage?.image_provider || slide.image_provider || '',
        image_model: selectedImage?.image_model || slide.image_model || '',
        image_steps: selectedImage?.image_steps ?? slide.image_steps ?? null,
        status: selectedImage?.status || slide.status || 'ready',
        motion_status: selectedMotion?.status || (selectedMotion ? 'ready' : 'not_requested'),
        motion_provider: selectedMotion?.motion_provider || '',
        motion_video_url: selectedMotion?.motion_video_url || '',
        motion_video_path: selectedMotion?.motion_video_path || '',
      };
    });
    const selectedSlide = updatedSlides[targetIndex];
    setOptimisticVideoSlides(updatedSlides);
    const { error } = await supabase
      .from('notebooks')
      .update({
        video_overview_slides: updatedSlides,
        video_overview_preview_url: selectedSlide?.image_url || (notebook as any)?.video_overview_preview_url || null,
      } as any)
      .eq('id', notebookId);
    if (error) {
      setOptimisticVideoSlides(null);
      console.error('Slide variant selection failed', error);
      alert('Impossible de sélectionner cette variante.');
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
  };

  const getStatusDisplay = () => {
    if (isAutoRefreshing) {
      return {
        icon: null,
        text: "Actualisation de l’URL...",
        description: "Mise à jour de l’accès audio"
      };
    }
    
    if (audioIsGenerating) {
      return {
        icon: <Loader2 className="h-4 w-4 animate-spin text-blue-600" />,
        text: "Génération de l’audio...",
        description: "Cela peut prendre quelques minutes"
      };
    } else if (currentStatus === 'failed') {
      return {
        icon: <AlertCircle className="h-4 w-4 text-red-600" />,
        text: "La génération a échoué",
        description: "Veuillez réessayer"
      };
    } else if (currentStatus === 'completed' && hasValidAudio) {
      return {
        icon: <CheckCircle2 className="h-4 w-4 text-green-600" />,
        text: "Prêt à écouter",
        description: "Résumé audio disponible"
      };
    }
    return null;
  };

  const getVideoStatusDisplay = () => {
    if (currentVideoStatus === 'generating' || isGeneratingVideo) {
      const progressText = currentVideoProgress || "Création des illustrations et montage MP4";
      return {
        icon: <Loader2 className="h-4 w-4 animate-spin text-blue-600" />,
        text: "Génération de la vidéo...",
        description: progressText
      };
    } else if (currentVideoStatus === 'failed') {
      return {
        icon: <AlertCircle className="h-4 w-4 text-red-600" />,
        text: "La génération vidéo a échoué",
        description: "Veuillez réessayer"
      };
    } else if (currentVideoStatus === 'completed' && hasValidVideo) {
      return {
        icon: <CheckCircle2 className="h-4 w-4 text-green-600" />,
        text: "Vidéo prête",
        description: "MP4 illustré disponible"
      };
    }
    return null;
  };

  const isEditingMode = editingNote || isCreatingNote;
  const getPreviewText = (note: Note) => {
    if (note.source_type === 'ai_response') {
      // Use extracted_text if available, otherwise parse the content
      if (note.extracted_text) {
        return note.extracted_text;
      }
      try {
        const parsed = JSON.parse(note.content);
        if (parsed.segments && parsed.segments[0]) {
          return parsed.segments[0].text;
        }
      } catch (e) {
        // If parsing fails, use content as-is
      }
    }

    // For user notes or fallback, use the content directly
    const contentToUse = note.content;
    return contentToUse.length > 100 ? contentToUse.substring(0, 100) + '...' : contentToUse;
  };

  if (isEditingMode) {
    return <div className="w-full bg-gray-50 border-l border-gray-200 flex flex-col h-full overflow-hidden">
        <NoteEditor note={editingNote || undefined} onSave={handleSaveNote} onDelete={editingNote ? handleDeleteNote : undefined} onCancel={handleCancel} isLoading={isCreating || isUpdating || isDeleting} onCitationClick={onCitationClick} />
      </div>;
  }

  return <div className="w-full bg-gray-50 border-l border-gray-200 flex flex-col h-full overflow-hidden">
      <div className="p-4 border-b border-gray-200 flex-shrink-0">
        <h2 className="text-lg font-medium text-gray-900">Studio</h2>
      </div>

      <ScrollArea className="flex-1">
        <div className="p-2 sm:p-3">
          {/* Résumé audio */}
          <Card className="p-1.5 sm:p-2 mb-2 sm:mb-3 border border-gray-200">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-sm font-medium text-gray-900">Narration</h3>
            {audioHistory.length > 0 && <span className="text-[11px] text-gray-500">{audioHistory.length} audio{audioHistory.length > 1 ? 's' : ''}</span>}
          </div>

            <Card className="p-1.5 sm:p-2 border border-gray-200 mt-2">
              <div className="flex flex-wrap items-center justify-between gap-1.5 mb-2">
                <div className="min-w-0">
                  <h4 className="text-sm font-medium text-gray-900">Créer un nouvel audio</h4>
                  <p className="text-[11px] text-gray-500 truncate">Voix, durée et modèle du script</p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {(notebookAudioStatus === 'generating' || Boolean((notebook as any)?.audio_overview_pending)) && <Button type="button" size="sm" variant="outline" onClick={handleResetAudioGeneration} disabled={isResettingAudio} className="h-8 px-2 text-amber-700 border-amber-300 hover:bg-amber-50" title="Annuler/débloquer la génération audio en cours">
                    {isResettingAudio ? <><Loader2 className="h-4 w-4 mr-1 animate-spin" />Annulation...</> : <><XCircle className="h-4 w-4 mr-1" />Annuler</>}
                  </Button>}
                  <Button size="sm" onClick={handleGénérerAudio} disabled={audioIsGenerating || isResettingAudio || !hasProcessedSource || isAutoRefreshing} className="h-8 px-3 text-white bg-slate-900 hover:bg-slate-800">
                    {audioIsGenerating ? <>
                        <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                        Génération...
                      </> : 'Générer'}
                  </Button>
                </div>
              </div>

              {getStatusDisplay() && <div className="flex items-center gap-2 mb-2 px-2 py-1 rounded-md bg-slate-50">
                {getStatusDisplay()!.icon}
                <p className="text-xs text-slate-900 truncate">{getStatusDisplay()!.text} · {getStatusDisplay()!.description}</p>
              </div>}

              {hasValidAudio && !audioError && currentStatus !== 'generating' && !isAutoRefreshing && <div className="mb-2">
                <AudioPlayer
                  audioUrl={notebook.audio_overview_url}
                  title={podcastType === 'interview' ? 'Interview' : podcastType === 'conversation' ? 'Conversation à deux voix' : 'Narration à une voix'}
                  notebookId={notebookId}
                  expiresAt={notebook.audio_url_expires_at}
                  onError={handleAudioError}
                  onRetry={handleAudioRéessayer}
                  onDeleted={handleAudioDeleted}
                  onUrlRefresh={handleUrlRefresh}
                  onDelete={handleDeleteSelectedAudio}
                />
              </div>}

              {audioError && <div className="flex items-center gap-2 mb-2 p-2 bg-red-50 rounded-md">
                <AlertCircle className="h-4 w-4 text-red-600" />
                <p className="text-sm text-red-600 flex-1">Audio indisponible</p>
                <Button size="sm" variant="outline" onClick={handleAudioRéessayer} className="h-7 text-red-600 border-red-300 hover:bg-red-50">
                  <RefreshCw className="h-4 w-4 mr-1" />Réessayer
                </Button>
                {selectedAudioHistory && <Button size="sm" variant="outline" onClick={handleDeleteSelectedAudio} className="h-7 text-red-700 border-red-300 hover:bg-red-50">
                  <Trash2 className="h-4 w-4 mr-1" />Supprimer
                </Button>}
              </div>}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 sm:gap-2 mb-2">
                <div className="space-y-1">
                  <Label htmlFor="audio-podcast-type" className="text-[11px] font-medium text-gray-700">Type</Label>
                  <Select value={podcastType} onValueChange={(value) => {
                    const nextType = value as 'narration' | 'conversation' | 'interview';
                    setPodcastType(nextType);
                    setSpeakerMode(nextType === 'narration' ? 'one' : 'two');
                  }} disabled={!hasProcessedSource || audioIsGenerating || isAutoRefreshing}>
                    <SelectTrigger id="audio-podcast-type" className="h-8 bg-white text-xs">
                      <SelectValue placeholder="Type" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="narration">Narration</SelectItem>
                      <SelectItem value="conversation">Conversation</SelectItem>
                      <SelectItem value="interview">Interview</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="audio-duration-select" className="text-[11px] font-medium text-gray-700">Durée</Label>
                  <Select value={selectedDuration} onValueChange={setSelectedDuration} disabled={!hasProcessedSource || audioIsGenerating || isAutoRefreshing}>
                    <SelectTrigger id="audio-duration-select" className="h-8 bg-white text-xs">
                      <SelectValue placeholder="Durée" />
                    </SelectTrigger>
                    <SelectContent>
                      {durationOptions.map(duration => <SelectItem key={duration.value} value={duration.value}>{duration.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="audio-text-model-select" className="text-[11px] font-medium text-gray-700">Modèle</Label>
                  <Select value={selectedTextModel} onValueChange={setSelectedTextModel} disabled={!hasProcessedSource || audioIsGenerating || isAutoRefreshing}>
                    <SelectTrigger id="audio-text-model-select" className="h-8 bg-white text-xs">
                      <SelectValue placeholder="Modèle" />
                    </SelectTrigger>
                    <SelectContent>
                      {textModelOptions.map(model => <SelectItem key={model.value} value={model.value}>{model.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className={`grid gap-1.5 sm:gap-2 ${podcastType !== 'narration' ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'}`}>
                <div className="space-y-1">
                  <Label htmlFor="audio-voice-1-select" className="text-[11px] font-medium text-gray-700">{podcastType === 'interview' ? 'Intervieweur' : podcastType === 'conversation' ? 'Voix 1' : 'Voix'}</Label>
                  <div className="flex gap-1.5">
                    <Select value={selectedVoice1} onValueChange={setSelectedVoice1} disabled={!hasProcessedSource || audioIsGenerating || isAutoRefreshing}>
                      <SelectTrigger id="audio-voice-1-select" className="h-8 bg-white text-xs">
                        <SelectValue placeholder="Voix" />
                      </SelectTrigger>
                      <SelectContent>
                        {voiceOptions.map(voice => <SelectItem key={voice.value} value={voice.value}>{voice.label}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    <Button type="button" size="sm" variant="outline" className="h-8 px-2" onClick={() => handlePreviewVoice(selectedVoice1)} disabled={previewingVoice !== null} title="Prévisualiser cette voix">
                      {previewingVoice === selectedVoice1 ? <Loader2 className="h-4 w-4 animate-spin" /> : <Volume2 className="h-4 w-4" />}
                    </Button>
                  </div>
                </div>

                {podcastType !== 'narration' && <div className="space-y-1">
                  <Label htmlFor="audio-voice-2-select" className="text-[11px] font-medium text-gray-700">{podcastType === 'interview' ? 'Auteur invité' : 'Voix 2'}</Label>
                  <div className="flex gap-1.5">
                    <Select value={selectedVoice2} onValueChange={setSelectedVoice2} disabled={!hasProcessedSource || audioIsGenerating || isAutoRefreshing}>
                      <SelectTrigger id="audio-voice-2-select" className="h-8 bg-white text-xs">
                        <SelectValue placeholder="Voix 2" />
                      </SelectTrigger>
                      <SelectContent>
                        {voiceOptions.map(voice => <SelectItem key={voice.value} value={voice.value}>{voice.label}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    <Button type="button" size="sm" variant="outline" className="h-8 px-2" onClick={() => handlePreviewVoice(selectedVoice2)} disabled={previewingVoice !== null} title="Prévisualiser cette voix">
                      {previewingVoice === selectedVoice2 ? <Loader2 className="h-4 w-4 animate-spin" /> : <Volume2 className="h-4 w-4" />}
                    </Button>
                  </div>
                </div>}
              </div>

              {(selectedVoice1 === 'voice-cloning' || selectedVoice2 === 'voice-cloning') && <div className="mt-2 rounded-md border border-dashed border-slate-300 bg-slate-50 p-2 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-medium text-slate-900">Voice cloning</p>
                    <p className="text-[11px] text-slate-600">Choisis Qwen clone ou Fish Audio local. Fish est meilleur mais beaucoup plus lent/lourd ; extrait conseillé 10–20 s clair, durée limitée à 5 min.</p>
                  </div>
                  {voiceCloneProfiles.length > 0 && <span className="rounded bg-emerald-100 px-2 py-0.5 text-[10px] text-emerald-800">{voiceCloneProfiles.length} clone{voiceCloneProfiles.length > 1 ? 's' : ''}</span>}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2">
                  <input
                    value={voiceCloneName}
                    onChange={(event) => setVoiceCloneName(event.target.value)}
                    placeholder="Nom de la voix"
                    disabled={isCreatingVoiceClone || audioIsGenerating}
                    className="h-8 rounded-md border border-gray-200 bg-white px-2 text-xs text-gray-800"
                  />
                  <Button type="button" size="sm" variant="outline" className="h-8" onClick={() => voiceCloneFileInputRef.current?.click()} disabled={isCreatingVoiceClone || audioIsGenerating}>
                    Importer audio
                  </Button>
                </div>
                <input
                  ref={voiceCloneFileInputRef}
                  type="file"
                  accept="audio/wav,audio/x-wav,audio/mpeg,audio/mp3,audio/mp4,audio/m4a,audio/x-m4a,audio/ogg,audio/flac,.wav,.mp3,.m4a,.ogg,.flac"
                  className="hidden"
                  onChange={(event) => setVoiceCloneFile(event.target.files?.[0] || null)}
                />
                <div className="flex items-start gap-2 rounded border border-slate-200 bg-white px-2 py-1.5">
                  <Checkbox
                    id="voice-clone-fish-engine"
                    checked={useFishVoiceClone}
                    onCheckedChange={(checked) => setUseFishVoiceClone(checked === true)}
                    disabled={isCreatingVoiceClone || audioIsGenerating}
                    className="mt-0.5"
                  />
                  <div className="min-w-0">
                    <Label htmlFor="voice-clone-fish-engine" className="cursor-pointer text-[11px] font-medium text-slate-800">Utiliser Fish Audio local</Label>
                    <p className="text-[10px] text-slate-500">Décoché = Qwen clone. Fish est meilleur mais très lent/lourd ; texte automatiquement découpé et plafonné.</p>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <p className="min-w-0 truncate text-[11px] text-slate-600">{voiceCloneFile ? voiceCloneFile.name : 'Formats : wav, mp3, m4a, ogg, flac'}</p>
                  <Button type="button" size="sm" className="h-8 bg-slate-900 text-white hover:bg-slate-800" onClick={handleCreateVoiceClone} disabled={isCreatingVoiceClone || !voiceCloneFile || !voiceCloneName.trim()}>
                    {isCreatingVoiceClone ? <><Loader2 className="h-3 w-3 mr-1 animate-spin" />Create...</> : 'Create'}
                  </Button>
                </div>
              </div>}
            </Card>

            {audioHistory.length > 0 && <div className="mt-2 rounded-md border border-gray-200 bg-white p-1.5 sm:p-2 space-y-1">
              <div className="flex items-center justify-between">
                <p className="text-[11px] font-medium text-gray-700">Historique audio</p>
                <span className="text-[10px] text-gray-500">↻ Revoice utilise les voix ci-dessus · {audioHistory.length} version{audioHistory.length > 1 ? 's' : ''}</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {audioHistory.slice().reverse().map((entry, index) => <div key={entry.id} className={`min-w-0 rounded border px-2 py-1 text-[11px] ${entry.selected ? 'border-emerald-300 bg-emerald-50' : 'border-gray-200 bg-gray-50 hover:border-slate-400'}`}>
                  <div className="flex items-start gap-1.5">
                    <button type="button" className="min-w-0 flex-1 text-left" onClick={() => handleSelectAudioHistory(entry.id)} disabled={entry.selected}>
                      <span className="block truncate font-medium text-gray-800">{entry.selected ? '✓ ' : ''}Audio #{audioHistory.length - index} · {formatDateTime(entry.created_at)}</span>
                      <span className="block truncate text-[10px] text-gray-500">
                        {getAudioHistoryLabel(entry)}
                        {entry.attached_video?.video_url ? ' · vidéo' : ''}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`mt-0.5 rounded p-1 ${entry.script_available || entry.script_text ? 'text-slate-700 hover:bg-slate-100 hover:text-slate-900' : 'text-gray-300 cursor-not-allowed'}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleEditRevoiceAudioHistoryEntry(entry);
                      }}
                      disabled={!(entry.script_available || entry.script_text) || audioIsGenerating || isRevoicing || isAutoRefreshing || isLoadingRevoiceScript}
                      title={entry.script_available || entry.script_text ? 'Modifier le texte puis Revoice avec les voix sélectionnées' : 'Texte indisponible pour cet ancien audio'}
                    >
                      {isLoadingRevoiceScript && revoiceDraftEntry?.id === entry.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Edit className="h-3.5 w-3.5" />}
                    </button>
                    <button
                      type="button"
                      className={`mt-0.5 rounded p-1 ${entry.script_available || entry.script_text ? 'text-slate-700 hover:bg-slate-100 hover:text-slate-900' : 'text-gray-300 cursor-not-allowed'}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleRevoiceAudioHistoryEntry(entry);
                      }}
                      disabled={!(entry.script_available || entry.script_text) || audioIsGenerating || isRevoicing || isAutoRefreshing}
                      title={entry.script_available || entry.script_text ? 'Revoice avec les voix sélectionnées ci-dessus, sans modifier le script' : 'Revoice indisponible : script non stocké pour cet ancien audio'}
                    >
                      {isRevoicing && entry.selected ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                    </button>
                    <button
                      type="button"
                      className="mt-0.5 rounded p-1 text-red-600 hover:bg-red-50 hover:text-red-700"
                      onClick={(event) => {
                        event.stopPropagation();
                        handleDeleteAudioHistoryEntry(entry.id);
                      }}
                      title="Supprimer cet audio de l’historique"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>)}
              </div>
            </div>}

            {revoiceDraftEntry && <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-amber-950">Modifier le texte du Revoice</p>
                  <p className="text-[11px] text-amber-800">Le texte ci-dessous sera synthétisé tel quel et stocké dans la nouvelle entrée d’historique.</p>
                </div>
                <Button type="button" size="sm" variant="outline" className="h-7 px-2" onClick={() => {
                  setRevoiceDraftEntry(null);
                  setRevoiceDraftText('');
                }} disabled={audioIsGenerating || isRevoicing}>
                  Annuler
                </Button>
              </div>
              <Textarea
                value={revoiceDraftText}
                onChange={(event) => setRevoiceDraftText(event.target.value)}
                disabled={isLoadingRevoiceScript || audioIsGenerating || isRevoicing}
                className="min-h-[220px] bg-white text-xs leading-relaxed"
                placeholder={isLoadingRevoiceScript ? 'Chargement du script...' : 'Texte à lire par le Revoice'}
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-amber-800">{revoiceDraftText.trim().length} caractère{revoiceDraftText.trim().length > 1 ? 's' : ''} · voix sélectionnées ci-dessus</p>
                <Button type="button" size="sm" className="h-8 bg-slate-900 text-white hover:bg-slate-800" onClick={handleSubmitEditedRevoice} disabled={isLoadingRevoiceScript || audioIsGenerating || isRevoicing || !revoiceDraftText.trim()}>
                  {isRevoicing ? <><Loader2 className="h-4 w-4 mr-1 animate-spin" />Revoice...</> : 'Revoice avec ce texte'}
                </Button>
              </div>
            </div>}
        </Card>

        {/* Vidéo illustrée */}
        <Card className="p-4 mb-4 border border-gray-200">
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-medium text-gray-900">Vidéo illustrée</h3>
          </div>

          {(previewUrl || currentSlide) && <div className="space-y-3 mb-3 rounded-md border border-gray-200 p-2 bg-white">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-gray-700">
                Preview image {videoSlides.length > 0 ? `${currentSlideIndex + 1}/${videoSlides.length}` : ''}
                {currentSlide?.status === 'pending_regeneration' && <span className="ml-2 rounded bg-amber-100 px-2 py-0.5 text-amber-800">à régénérer</span>}
                {currentSlide?.status === 'regenerating' && <span className="ml-2 rounded bg-blue-100 px-2 py-0.5 text-blue-800">régénération...</span>}
                {currentSlide?.status === 'regeneration_failed' && <span className="ml-2 rounded bg-red-100 px-2 py-0.5 text-red-800">échec régénération</span>}
                {currentSlide?.motion_status === 'generating' && <span className="ml-2 rounded bg-blue-100 px-2 py-0.5 text-blue-800">animation...</span>}
                {currentSlide?.motion_status === 'ready' && <span className="ml-2 rounded bg-emerald-100 px-2 py-0.5 text-emerald-800">animée</span>}
                {currentSlide?.motion_status && ['failed', 'upload_failed'].includes(currentSlide.motion_status) && <span className="ml-2 rounded bg-red-100 px-2 py-0.5 text-red-800">échec animation</span>}
              </p>
              {currentSlide?.error_message && <p className="mt-1 rounded border border-red-200 bg-red-50 px-2 py-1 text-[11px] text-red-800">{currentSlide.error_message}</p>}
              {videoSlides.length > 1 && <div className="flex gap-1">
                <Button variant="outline" size="sm" className="h-7 px-2" onClick={() => setCurrentSlideIndex(Math.max(0, currentSlideIndex - 1))} disabled={currentSlideIndex <= 0}>
                  <ChevronLeft className="h-3 w-3" />
                </Button>
                <Button variant="outline" size="sm" className="h-7 px-2" onClick={() => setCurrentSlideIndex(Math.min(videoSlides.length - 1, currentSlideIndex + 1))} disabled={currentSlideIndex >= videoSlides.length - 1}>
                  <ChevronRight className="h-3 w-3" />
                </Button>
              </div>}
            </div>
            {previewUrl && <img
              src={previewUrl}
              alt="Preview image vidéo"
              className={`w-full rounded-md bg-black object-contain ${selectedVideoAspect === 'portrait' ? 'max-h-[420px]' : ''}`}
            />}
            {currentSlide?.motion_video_url && <div className="space-y-1">
              <p className="text-xs font-medium text-gray-700">Vidéo courte image→vidéo</p>
              <video
                src={currentSlide.motion_video_url}
                controls
                loop
                muted
                className={`w-full rounded-md bg-black ${selectedVideoAspect === 'portrait' ? 'max-h-[420px]' : ''}`}
              />
              <p className="text-[11px] text-gray-500">Cette vidéo courte sera répétée pendant la durée de cette image au remix.</p>
            </div>}
            {currentSlide && <div className="space-y-2">
              <Label className="text-xs font-medium text-gray-700">Description de l’image</Label>
              <Textarea
                value={editedSlideDescription}
                onChange={(event) => setEditedSlideDescription(event.target.value)}
                className="min-h-[96px] text-xs"
                placeholder="Décris l’image à générer..."
              />
              {currentSlide.text && <p className="text-[11px] text-gray-500 line-clamp-3">Audio : {currentSlide.text}</p>}
              {currentSlide.image_variants.length > 0 && <div className="rounded-md border border-gray-200 bg-gray-50 p-2 space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-gray-700">Images générées</p>
                  <span className="text-[11px] text-gray-500">{currentSlide.image_variants.length} variante{currentSlide.image_variants.length > 1 ? 's' : ''}</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {currentSlide.image_variants.map((variant, index) => <button
                    key={variant.id}
                    type="button"
                    onClick={() => handleSelectSlideVariant('image', variant.id)}
                    className={`overflow-hidden rounded border text-left ${variant.selected ? 'border-emerald-400 ring-2 ring-emerald-200' : 'border-gray-200 hover:border-slate-400'}`}
                    title={variant.description || `Image ${index + 1}`}
                  >
                    <img src={variant.image_url} alt={`Variante image ${index + 1}`} className="h-20 w-full object-cover bg-black" />
                    <div className="p-1">
                      <p className="truncate text-[11px] font-medium text-gray-700">{variant.selected ? '✓ ' : ''}Image {index + 1}</p>
                      <p className="truncate text-[10px] text-gray-500">{variant.style || variant.provider || formatDateTime(variant.created_at)}</p>
                    </div>
                  </button>)}
                </div>
              </div>}
              {currentSlide.motion_variants.length > 0 && <div className="rounded-md border border-gray-200 bg-gray-50 p-2 space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-gray-700">Animations image→vidéo</p>
                  <span className="text-[11px] text-gray-500">{currentSlide.motion_variants.length} variante{currentSlide.motion_variants.length > 1 ? 's' : ''}</span>
                </div>
                <div className="space-y-1.5">
                  {currentSlide.motion_variants.map((variant, index) => <div key={variant.id} className={`flex items-center justify-between gap-2 rounded border p-2 text-xs ${variant.selected ? 'border-emerald-300 bg-emerald-50' : 'border-gray-200 bg-white'}`}>
                    <div className="min-w-0">
                      <p className="truncate font-medium text-gray-800">{variant.selected ? '✓ ' : ''}Animation {index + 1}</p>
                      <p className="truncate text-[11px] text-gray-500">{variant.motion_provider || variant.status || formatDateTime(variant.created_at)}</p>
                    </div>
                    <Button size="sm" variant={variant.selected ? 'default' : 'outline'} className="h-7 px-2 shrink-0" onClick={() => handleSelectSlideVariant('motion', variant.id)} disabled={variant.selected}>
                      {variant.selected ? 'Active' : 'Choisir'}
                    </Button>
                  </div>)}
                </div>
              </div>}
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1.5">
                  <Label htmlFor="regen-style-select" className="text-xs font-medium text-gray-700">Style image</Label>
                  <Select value={selectedVideoStyle} onValueChange={setSelectedVideoStyle} disabled={currentSlideRegenerating}>
                    <SelectTrigger id="regen-style-select" className="h-9 bg-white">
                      <SelectValue placeholder="Style" />
                    </SelectTrigger>
                    <SelectContent>
                      {videoStyleOptions.map(style => <SelectItem key={style.value} value={style.value}>{style.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  {selectedVideoStyle === 'custom' && <input
                    value={customVideoStyle}
                    onChange={(event) => setCustomVideoStyle(event.target.value)}
                    placeholder="Calligraphy chinoises…"
                    disabled={currentSlideRegenerating}
                    className="h-8 w-full rounded-md border border-gray-200 bg-white px-2 text-xs text-gray-800"
                  />}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="regen-aspect-select" className="text-xs font-medium text-gray-700">Format image</Label>
                  <Select value={selectedVideoAspect} onValueChange={(value) => setSelectedVideoAspect(value as 'landscape' | 'portrait')} disabled={currentSlideRegenerating}>
                    <SelectTrigger id="regen-aspect-select" className="h-9 bg-white">
                      <SelectValue placeholder="Format" />
                    </SelectTrigger>
                    <SelectContent>
                      {videoAspectOptions.map(aspect => <SelectItem key={aspect.value} value={aspect.value}>{aspect.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1.5">
                  <Label htmlFor="regen-provider-select" className="text-xs font-medium text-gray-700">Moteur</Label>
                  <Select value={selectedImageProvider} onValueChange={(value) => setSelectedImageProvider(value as 'auto' | 'lens' | 'local' | 'fal')} disabled={currentSlideRegenerating}>
                    <SelectTrigger id="regen-provider-select" className="h-9 bg-white">
                      <SelectValue placeholder="Moteur" />
                    </SelectTrigger>
                    <SelectContent>
                      {imageProviderOptions.map(provider => <SelectItem key={provider.value} value={provider.value}>{provider.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="regen-fal-model-select" className="text-xs font-medium text-gray-700">Modèle image</Label>
                  <Select value={selectedFalModel} onValueChange={(value) => { setSelectedFalModel(value as 'flux-dev' | 'gpt-image' | 'grok-imagine' | 'nano-banana'); setSelectedImageProvider('fal'); }} disabled={currentSlideRegenerating || selectedImageProvider === 'local' || selectedImageProvider === 'lens'}>
                    <SelectTrigger id="regen-fal-model-select" className="h-9 bg-white">
                      <SelectValue placeholder="Modèle image" />
                    </SelectTrigger>
                    <SelectContent>
                      {falModelOptions.map(model => <SelectItem key={model.value} value={model.value}>{model.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="regen-image-steps-select" className="text-xs font-medium text-gray-700">Qualité</Label>
                  <Select value={selectedImageSteps} onValueChange={setSelectedImageSteps} disabled={currentSlideRegenerating}>
                    <SelectTrigger id="regen-image-steps-select" className="h-9 bg-white">
                      <SelectValue placeholder="Steps" />
                    </SelectTrigger>
                    <SelectContent>
                      {imageStepOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <Button size="sm" variant="outline" onClick={handleRegenerateCurrentSlide} disabled={currentSlideRegenerating || !editedSlideDescription.trim()} className="w-full">
                {currentSlideRegenerating ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Régénération...</> : <><RefreshCw className="h-4 w-4 mr-2" />Régénérer cette image maintenant</>}
              </Button>
              <Button size="sm" variant="outline" onClick={handleAnimateCurrentSlide} disabled={currentSlideAnimating || currentSlide.status !== 'ready' || !currentSlide.image_url} className="w-full">
                {currentSlideAnimating ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Création image→vidéo...</> : <><Video className="h-4 w-4 mr-2" />Créer une vidéo courte pour cette image</>}
              </Button>
              <p className="text-[11px] text-gray-500">Optionnel : si aucune vidéo courte n’est prête, le montage garde l’image fixe. Si elle existe, “Remixer” la boucle pour remplir la durée de la slide.</p>
            </div>}
          </div>}

          {hasValidVideo && <div className="space-y-3 mb-3">
            <video
              src={notebook.video_overview_url}
              controls
              className={`w-full rounded-md bg-black ${notebook.video_overview_aspect === 'portrait' ? 'max-h-[420px]' : ''}`}
            />
            <p className="text-xs text-gray-600">
              Style : {customStyleForDisplay || videoStyleOptions.find(option => option.value === notebook.video_overview_style)?.label || 'Illustration'} · Format : {videoAspectOptions.find(option => option.value === notebook.video_overview_aspect)?.label || 'Paysage 16:9'}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <Button size="sm" variant="outline" onClick={handleRemixVideo} disabled={!canRemixVideo || isRemixingVideo || isGeneratingVideo || currentVideoStatus === 'generating'} className="w-full">
                {isRemixingVideo || currentVideoStatus === 'generating' ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Remix...</> : <><RefreshCw className="h-4 w-4 mr-2" />Remixer</>}
              </Button>
              <Button size="sm" variant="outline" onClick={handleDownloadVideo} className="w-full">
                <Download className="h-4 w-4 mr-2" />Sauvegarder la vidéo
              </Button>
            </div>
            {!canRemixVideo && videoSlides.length > 0 && <p className="text-xs text-gray-500">Toutes les images doivent être prêtes avant de remixer la vidéo.</p>}
          </div>}

          <Card className="p-3 border border-gray-200">
            <div className="flex items-center space-x-3 mb-3">
              <div className="w-8 h-8 rounded flex items-center justify-center">
                <Video className="h-5 w-5 text-slate-900" />
              </div>
              <div className="flex-1">
                <h4 className="font-medium text-gray-900">Créer une vidéo avec illustrations</h4>
                <p className="text-sm text-gray-600">Choisis un résumé audio déjà généré ou importe ton propre audio.</p>
              </div>
            </div>

            {getVideoStatusDisplay() && <div className="flex items-center space-x-2 mb-3 p-2 rounded-md bg-transparent">
              {getVideoStatusDisplay()!.icon}
              <div className="flex-1">
                <p className="text-sm font-medium text-slate-900">{getVideoStatusDisplay()!.text}</p>
                <p className="text-xs text-slate-900">{getVideoStatusDisplay()!.description}</p>
              </div>
            </div>}

            {(currentVideoStatus === 'generating' || currentVideoStatus === 'failed' || videoSlides.some((slide: any) => slide?.status === 'pending_regeneration' || slide?.status === 'regenerating')) && <Button
              size="sm"
              variant="outline"
              onClick={() => handleResetVideoGeneration(false)}
              disabled={isResettingVideo}
              className={`w-full mb-3 ${currentVideoStatus === 'generating' ? 'border-red-300 text-red-800 hover:bg-red-50' : 'border-amber-300 text-amber-800 hover:bg-amber-50'}`}
            >
              {isResettingVideo ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />{currentVideoStatus === 'generating' ? 'Annulation...' : 'Réinitialisation...'}</> : currentVideoStatus === 'generating' ? <><XCircle className="h-4 w-4 mr-2" />Annuler la génération</> : <><RefreshCw className="h-4 w-4 mr-2" />Reset génération vidéo bloquée</>}
            </Button>}

            {hasVideoAssets && currentVideoStatus !== 'generating' && <Button
              size="sm"
              variant="outline"
              onClick={() => handleResetVideoGeneration(true)}
              disabled={isResettingVideo}
              className="w-full mb-3 border-red-300 text-red-800 hover:bg-red-50"
            >
              {isResettingVideo ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Suppression...</> : <><Trash2 className="h-4 w-4 mr-2" />Remettre à zéro images + vidéo</>}
            </Button>}

            <div className="mb-3 space-y-3">
              {videoSettingsLocked && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md p-2">
                Paramètres vidéo verrouillés après démarrage : utilise les contrôles de l’image courante pour retoucher, “Remixer” pour remonter le MP4, ou “Remettre à zéro” pour repartir de zéro.
              </p>}
              <div className="space-y-1.5">
                <Label htmlFor="video-audio-source-select" className="text-xs font-medium text-gray-700">Audio de la vidéo</Label>
                <Select value={videoAudioSource} onValueChange={(value) => setVideoAudioSource(value as 'generated' | 'upload')} disabled={videoSettingsLocked}>
                  <SelectTrigger id="video-audio-source-select" className="h-9 bg-white">
                    <SelectValue placeholder="Source audio" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="generated">Utiliser le résumé audio généré</SelectItem>
                    <SelectItem value="upload">Importer un fichier audio</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {videoAudioSource === 'upload' && <div className="space-y-1.5">
                <Label htmlFor="video-audio-file" className="text-xs font-medium text-gray-700">Fichier audio</Label>
                <input
                  id="video-audio-file"
                  type="file"
                  accept="audio/mpeg,audio/wav,audio/x-wav,audio/mp4,audio/m4a,audio/x-m4a,audio/aac,audio/x-aac,.mp3,.wav,.m4a,.mp4,.aac"
                  onChange={handleImportedVideoAudioChange}
                  disabled={videoSettingsLocked}
                  className="block w-full text-xs text-gray-700 file:mr-3 file:rounded-md file:border-0 file:bg-slate-900 file:px-3 file:py-2 file:text-xs file:font-medium file:text-white hover:file:bg-slate-800"
                />
                {importedVideoAudioFile && <p className="text-xs text-gray-500">Sélectionné : {importedVideoAudioFile.name}</p>}
              </div>}

              <div className="space-y-1.5">
                <Label htmlFor="video-style-select" className="text-xs font-medium text-gray-700">Style</Label>
                <Select value={selectedVideoStyle} onValueChange={setSelectedVideoStyle} disabled={videoSettingsLocked}>
                  <SelectTrigger id="video-style-select" className="h-9 bg-white">
                    <SelectValue placeholder="Style d’illustration" />
                  </SelectTrigger>
                  <SelectContent>
                    {videoStyleOptions.map(style => <SelectItem key={style.value} value={style.value}>{style.label}</SelectItem>)}
                  </SelectContent>
                </Select>
                {selectedVideoStyle === 'custom' && <input
                  value={customVideoStyle}
                  onChange={(event) => setCustomVideoStyle(event.target.value)}
                  placeholder="Calligraphy chinoises…"
                  disabled={videoSettingsLocked}
                  className="h-8 w-full rounded-md border border-gray-200 bg-white px-2 text-xs text-gray-800"
                />}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="video-aspect-select" className="text-xs font-medium text-gray-700">Format</Label>
                  <Select value={selectedVideoAspect} onValueChange={(value) => setSelectedVideoAspect(value as 'landscape' | 'portrait')} disabled={videoSettingsLocked}>
                    <SelectTrigger id="video-aspect-select" className="h-9 bg-white">
                      <SelectValue placeholder="Format" />
                    </SelectTrigger>
                    <SelectContent>
                      {videoAspectOptions.map(aspect => <SelectItem key={aspect.value} value={aspect.value}>{aspect.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="video-interval-select" className="text-xs font-medium text-gray-700">Cadence</Label>
                  <Select value={selectedVideoInterval} onValueChange={setSelectedVideoInterval} disabled={videoSettingsLocked}>
                    <SelectTrigger id="video-interval-select" className="h-9 bg-white">
                      <SelectValue placeholder="Cadence" />
                    </SelectTrigger>
                    <SelectContent>
                      {videoIntervalOptions.map(interval => <SelectItem key={interval.value} value={interval.value}>{interval.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="image-provider-select" className="text-xs font-medium text-gray-700">Modèle image</Label>
                  <Select value={selectedImageProvider} onValueChange={(value) => setSelectedImageProvider(value as 'auto' | 'lens' | 'local' | 'fal')} disabled={videoSettingsLocked}>
                    <SelectTrigger id="image-provider-select" className="h-9 bg-white">
                      <SelectValue placeholder="Modèle" />
                    </SelectTrigger>
                    <SelectContent>
                      {imageProviderOptions.map(provider => <SelectItem key={provider.value} value={provider.value}>{provider.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="fal-model-select" className="text-xs font-medium text-gray-700">Modèle image</Label>
                  <Select value={selectedFalModel} onValueChange={(value) => { setSelectedFalModel(value as 'flux-dev' | 'gpt-image' | 'grok-imagine' | 'nano-banana'); setSelectedImageProvider('fal'); }} disabled={videoSettingsLocked || selectedImageProvider === 'local' || selectedImageProvider === 'lens'}>
                    <SelectTrigger id="fal-model-select" className="h-9 bg-white">
                      <SelectValue placeholder="Modèle image" />
                    </SelectTrigger>
                    <SelectContent>
                      {falModelOptions.map(model => <SelectItem key={model.value} value={model.value}>{model.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="image-steps-select" className="text-xs font-medium text-gray-700">Qualité image</Label>
                  <Select value={selectedImageSteps} onValueChange={setSelectedImageSteps} disabled={videoSettingsLocked}>
                    <SelectTrigger id="image-steps-select" className="h-9 bg-white">
                      <SelectValue placeholder="Steps" />
                    </SelectTrigger>
                    <SelectContent>
                      {imageStepOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="slide-animation-select" className="text-xs font-medium text-gray-700">Image ou vidéo</Label>
                  <Select value={selectedSlideAnimationMode} onValueChange={(value) => setSelectedSlideAnimationMode(value as 'still' | 'loop_i2v')} disabled={videoSettingsLocked}>
                    <SelectTrigger id="slide-animation-select" className="h-9 bg-white">
                      <SelectValue placeholder="Mode slide" />
                    </SelectTrigger>
                    <SelectContent>
                      {slideAnimationOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {selectedImageProvider === 'auto' && <p className="text-xs text-gray-500">
                Auto essaie d’abord Flux2 local, puis le modèle image sélectionné si le local échoue. Prix affichés = estimations par image.
              </p>}

              {selectedImageProvider === 'lens' && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md p-2">
                Lens est instable sur cette machine : à utiliser seul, une image à la fois. Évite pendant une génération vidéo.
              </p>}

              {selectedSlideAnimationMode === 'loop_i2v' && <p className="text-xs text-gray-500">
                Chaque image sera animée par FAL image-to-video en court clip, puis le clip sera répété pour remplir la durée de sa slide. Coût estimé : ~$0.28 par image animée. Si l’animation échoue, la slide reste une image fixe.
              </p>}
            </div>

            <Button size="sm" onClick={handleGénérerVideo} disabled={!canGenerateVideo || isGeneratingVideo || currentVideoStatus === 'generating' || hasVideoAssets} className="w-full text-white bg-slate-900 hover:bg-slate-800">
              {isGeneratingVideo || currentVideoStatus === 'generating' ? <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                {currentVideoProgress || 'Génération...'}
                Génération vidéo...
              </> : hasValidVideo ? 'Regénérer la vidéo' : 'Générer la vidéo'}
            </Button>

            {videoAudioSource === 'generated' && !hasValidAudio && <p className="text-xs text-gray-500 mt-2">Génère d’abord un résumé audio, ou choisis “Importer un fichier audio”.</p>}
            {videoAudioSource === 'upload' && !importedVideoAudioFile && <p className="text-xs text-gray-500 mt-2">Choisis un fichier audio MP3, WAV, M4A ou MP4.</p>}
          </Card>
        </Card>

        {/* Notes Section */}
        <div className="mb-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-medium text-gray-900">Notes</h3>
            
          </div>
          
          <Button variant="outline" size="sm" className="w-full mb-4" onClick={handleCreateNote}>
            <Plus className="h-4 w-4 mr-2" />
            Ajouter une note
          </Button>

          {isLoading ? <div className="text-center py-8">
              <p className="text-sm text-gray-600">Chargement des notes...</p>
            </div> : notes && notes.length > 0 ? <div className="space-y-3">
              {notes.map(note => <Card key={note.id} className="p-3 border border-gray-200 hover:bg-gray-50 cursor-pointer" onClick={() => handleEditNote(note)}>
                  <div className="flex items-start justify-between">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center space-x-2 mb-1">
                        {note.source_type === 'ai_response' ? <Bot className="h-3 w-3 text-blue-600" /> : <User className="h-3 w-3 text-gray-600" />}
                        <span className="text-xs text-gray-500 uppercase">
                          {note.source_type === 'ai_response' ? 'Réponse IA' : 'Note'}
                        </span>
                      </div>
                      <h4 className="font-medium text-gray-900 truncate">{note.title}</h4>
                      <p className="text-sm text-gray-600 line-clamp-2 mt-1">
                        {getPreviewText(note)}
                      </p>
                      <p className="text-xs text-gray-500 mt-2">
                        {new Date(note.updated_at).toLocaleDateString()}
                      </p>
                    </div>
                    {note.source_type === 'user' && <Button variant="ghost" size="sm" className="ml-2">
                        <Edit className="h-3 w-3" />
                      </Button>}
                  </div>
                </Card>)}
            </div> : <div className="text-center py-8">
              <div className="w-16 h-16 bg-gray-200 rounded-lg mx-auto mb-4 flex items-center justify-center">
                <span className="text-gray-400 text-2xl">📄</span>
              </div>
              <h3 className="text-lg font-medium text-gray-900 mb-2">Les notes enregistrées apparaîtront ici</h3>
              <p className="text-sm text-gray-600">
                Save a chat message to create a new note, or click Ajouter une note above.
              </p>
            </div>}
        </div>
        </div>
      </ScrollArea>
    </div>;
};

export default StudioSidebar;
