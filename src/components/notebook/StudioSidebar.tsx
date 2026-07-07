import React, { useState, useEffect, ChangeEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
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
import NoteEditor from './NoteEditor';
import AudioPlayer from './AudioPlayer';
import { Citation } from '@/types/message';

interface StudioSidebarProps {
  notebookId?: string;
  isExpanded?: boolean;
  onCitationClick?: (citation: Citation) => void;
}

const StudioSidebar = ({
  notebookId,
  isExpanded,
  onCitationClick
}: StudioSidebarProps) => {
  const [editingNote, setEditingNote] = useState<Note | null>(null);
  const [isCreatingNote, setIsCreatingNote] = useState(false);
  const [audioError, setAudioError] = useState(false);
  const [speakerMode, setSpeakerMode] = useState<'one' | 'two'>('one');
  const [selectedVoice1, setSelectedVoice1] = useState('vivian');
  const [selectedVoice2, setSelectedVoice2] = useState('serena');
  const [selectedTextModel, setSelectedTextModel] = useState('qwythos:9b-q4');
  const [selectedDuration, setSelectedDuration] = useState('2');
  const [selectedVideoStyle, setSelectedVideoStyle] = useState('illustration');
  const [selectedVideoAspect, setSelectedVideoAspect] = useState<'landscape' | 'portrait'>('landscape');
  const [selectedVideoInterval, setSelectedVideoInterval] = useState('30');
  const [selectedImageSteps, setSelectedImageSteps] = useState('32');
  const [selectedImageProvider, setSelectedImageProvider] = useState<'auto' | 'lens' | 'local' | 'fal'>('fal');
  const [selectedFalModel, setSelectedFalModel] = useState<'flux-schnell' | 'flux-dev' | 'nano-banana'>('flux-schnell');
  const [selectedSlideAnimationMode, setSelectedSlideAnimationMode] = useState<'still' | 'loop_i2v'>('still');
  const [isAnimatingSlide, setIsAnimatingSlide] = useState(false);
  const [videoAudioSource, setVideoAudioSource] = useState<'generated' | 'upload'>('generated');
  const [importedVideoAudioFile, setImportedVideoAudioFile] = useState<File | null>(null);
  const [currentSlideIndex, setCurrentSlideIndex] = useState(0);
  const [editedSlideDescription, setEditedSlideDescription] = useState('');
  const [isRegeneratingSlide, setIsRegeneratingSlide] = useState(false);
  const [isRemixingVideo, setIsRemixingVideo] = useState(false);
  const [isResettingVideo, setIsResettingVideo] = useState(false);
  const [previewingVoice, setPreviewingVoice] = useState<string | null>(null);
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
    refreshAudioUrl,
    autoRefreshIfExpired,
    isGenerating,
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
  const hasValidAudio = notebook?.audio_overview_url && !checkAudioExpiry(notebook.audio_url_expires_at);
  const hasValidVideo = notebook?.video_overview_url && !checkVideoExpiry(notebook.video_url_expires_at);
  const currentStatus = generationStatus || notebook?.audio_overview_generation_status;
  const currentVideoStatus = videoGenerationStatus || notebook?.video_overview_generation_status;
  const currentVideoProgress = videoProgress || notebook?.video_overview_progress;
  const canGenerateVideo = videoAudioSource === 'upload' ? Boolean(importedVideoAudioFile) : Boolean(hasValidAudio);
  const videoSlides = Array.isArray((notebook as any)?.video_overview_slides) ? (notebook as any).video_overview_slides : [];
  const currentSlide = videoSlides[currentSlideIndex] || null;
  const previewUrl = currentSlide?.image_url || (notebook as any)?.video_overview_preview_url;
  const canRemixVideo = videoSlides.length > 0 && videoSlides.every((slide: any) => slide?.status === 'ready' && slide?.image_url);
  const hasVideoAssets = Boolean(hasValidVideo || previewUrl || videoSlides.length > 0);
  const videoSettingsLocked = Boolean(hasVideoAssets || isGeneratingVideo || currentVideoStatus === 'generating');
  
  // Check if at least one source has been successfully processed
  const hasProcessedSource = sources?.some(source => source.processing_status === 'completed') || false;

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
      setSelectedVideoStyle(currentSlide.style);
    }
    if (currentSlide.aspect && ['landscape', 'portrait'].includes(currentSlide.aspect)) {
      setSelectedVideoAspect(currentSlide.aspect);
    }
    if (currentSlide.image_provider && ['auto', 'lens', 'local', 'fal'].includes(currentSlide.image_provider)) {
      setSelectedImageProvider(currentSlide.image_provider);
    }
    if (currentSlide.image_model && ['flux-schnell', 'flux-dev', 'nano-banana'].includes(currentSlide.image_model)) {
      setSelectedFalModel(currentSlide.image_model);
    }
    if (currentSlide.image_steps) {
      setSelectedImageSteps(String(currentSlide.image_steps));
    }
  }, [currentSlideIndex, currentSlide?.style, currentSlide?.aspect, currentSlide?.image_provider, currentSlide?.image_model, currentSlide?.image_steps]);

  useEffect(() => {
    const hasPendingSlide = videoSlides.some((slide: any) =>
      slide?.status === 'pending_regeneration' ||
      slide?.status === 'regenerating' ||
      slide?.motion_status === 'generating'
    );
    if (!hasPendingSlide) return;
    const interval = setInterval(() => {
      queryClient.invalidateQueries({ queryKey: ['notebooks'] });
    }, 3000);
    return () => clearInterval(interval);
  }, [videoSlides, queryClient]);

  const handleRegenerateCurrentSlide = async () => {
    if (!notebookId || !currentSlide) return;
    setIsRegeneratingSlide(true);
    try {
      const res = await fetch('/video-api/v1/video/regenerate-slide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notebook_id: notebookId,
          index: currentSlideIndex,
          description: editedSlideDescription,
          style: selectedVideoStyle || notebook?.video_overview_style || 'illustration',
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
      console.error('Slide regeneration failed', error);
      alert('Impossible de régénérer cette image.');
    } finally {
      setIsRegeneratingSlide(false);
    }
  };

  const handleAnimateCurrentSlide = async () => {
    if (!notebookId || !currentSlide?.image_url) return;
    setIsAnimatingSlide(true);
    try {
      const res = await fetch('/video-api/v1/video/animate-slide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notebook_id: notebookId,
          index: currentSlideIndex,
          description: editedSlideDescription || currentSlide.description || currentSlide.text || '',
          aspect: selectedVideoAspect || notebook?.video_overview_aspect || 'landscape',
          slides: videoSlides,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      await queryClient.invalidateQueries({ queryKey: ['notebooks'] });
    } catch (error) {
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
          style: selectedVideoStyle || notebook?.video_overview_style || 'illustration',
          aspect: selectedVideoAspect || notebook?.video_overview_aspect || 'landscape',
          interval_seconds: Number(selectedVideoInterval || notebook?.video_overview_interval_seconds || 30),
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

  const voiceOptions = [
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

  const durationOptions = [
    { value: '2', label: 'Court (~2 min)' },
    { value: '5', label: '5 min' },
    { value: '12', label: '12 min' },
  ];

  const textModelOptions = [
    { value: 'qwythos:9b-q4', label: 'Qwythos 9B — défaut' },
    { value: 'qwen3.6-uncensored-tools:latest', label: 'Qwen 3.6 tools — long contexte' },
    { value: 'qwen3:8b-q4_K_M', label: 'Qwen3 8B — rapide' },
    { value: 'gemma4-uncensored:latest', label: 'Gemma 4 — alternatif' },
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
    { value: 'flux-schnell', label: 'FLUX Schnell' },
    { value: 'flux-dev', label: 'FLUX Dev' },
    { value: 'nano-banana', label: 'Nano Banana' },
  ];

  const slideAnimationOptions = [
    { value: 'still', label: 'Image fixe' },
    { value: 'loop_i2v', label: 'Image→vidéo FAL, bouclée' },
  ];

  useEffect(() => {
    if (speakerMode === 'two' && selectedVoice2 === selectedVoice1) {
      const fallback = voiceOptions.find(voice => voice.value !== selectedVoice1)?.value;
      if (fallback) setSelectedVoice2(fallback);
    }
  }, [speakerMode, selectedVoice1, selectedVoice2]);

  const handleGénérerAudio = () => {
    if (notebookId) {
      generateAudioOverview({
        notebookId,
        speakerMode,
        speaker1Voice: selectedVoice1,
        speaker2Voice: selectedVoice2,
        textModel: selectedTextModel,
        durationMinutes: Number(selectedDuration)
      });
      setAudioError(false);
    }
  };

  const handlePreviewVoice = async (voice: string) => {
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
        aspect: selectedVideoAspect,
        intervalSeconds: Number(selectedVideoInterval),
        imageSteps: Number(selectedImageSteps),
        imageProvider: selectedImageProvider,
        imageModel: selectedFalModel,
        slideAnimationMode: selectedSlideAnimationMode,
        audioSource: videoAudioSource,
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
    // Regenerate the audio overview
    handleGénérerAudio();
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

  const handleUrlRefresh = (notebookId: string) => {
    refreshAudioUrl(notebookId);
  };

  const getStatusDisplay = () => {
    if (isAutoRefreshing) {
      return {
        icon: null,
        text: "Actualisation de l’URL...",
        description: "Mise à jour de l’accès audio"
      };
    }
    
    if (currentStatus === 'generating' || isGenerating) {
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
        <div className="p-4">
          {/* Résumé audio */}
          <Card className="p-4 mb-4 border border-gray-200">
          <div className="flex items-center justify-between mb-3">
            <h3 className="font-medium text-gray-900">Résumé audio</h3>
          </div>

          {hasValidAudio && !audioError && currentStatus !== 'generating' && !isAutoRefreshing ? <AudioPlayer 
              audioUrl={notebook.audio_overview_url} 
              title={speakerMode === 'two' ? 'Conversation à deux voix' : 'Narration à une voix'} 
              notebookId={notebookId} 
              expiresAt={notebook.audio_url_expires_at} 
              onError={handleAudioError} 
              onRetry={handleAudioRéessayer} 
              onDeleted={handleAudioDeleted}
              onUrlRefresh={handleUrlRefresh}
            /> : <Card className="p-3 border border-gray-200">
              {/* Hide this div when generating or auto-refreshing */}
              {currentStatus !== 'generating' && !isGenerating && !isAutoRefreshing && <div className="flex items-center space-x-3 mb-3">
                  <div className="w-8 h-8 rounded flex items-center justify-center">
                    <svg xmlns="http://www.w3.org/2000/svg" height="24px" viewBox="0 -960 960 960" width="24px" fill="#111827">
                      <path d="M280-120v-123q-104-14-172-93T40-520h80q0 83 58.5 141.5T320-320h10q5 0 10-1 13 20 28 37.5t32 32.5q-10 3-19.5 4.5T360-243v123h-80Zm20-282q-43-8-71.5-40.5T200-520v-240q0-50 35-85t85-35q50 0 85 35t35 85v160H280v80q0 31 5 60.5t15 57.5Zm340 2q-50 0-85-35t-35-85v-240q0-50 35-85t85-35q50 0 85 35t35 85v240q0 50-35 85t-85 35Zm-40 280v-123q-104-14-172-93t-68-184h80q0 83 58.5 141.5T640-320q83 0 141.5-58.5T840-520h80q0 105-68 184t-172 93v123h-80Zm40-360q17 0 28.5-11.5T680-520v-240q0-17-11.5-28.5T640-800q-17 0-28.5 11.5T600-760v240q0 17 11.5 28.5T640-480Zm0-160Z" />
                    </svg>
                  </div>
                  <div className="flex-1">
                    <h4 className="font-medium text-gray-900">{speakerMode === 'two' ? 'Conversation à deux voix' : 'Narration à une voix'}</h4>
                    <p className="text-sm text-gray-600">{speakerMode === 'two' ? 'Dialogue entre deux locuteurs' : 'Monologue guidé par une seule voix'}</p>
                  </div>
                </div>}
              
              {/* Status Display */}
              {getStatusDisplay() && <div className="flex items-center space-x-2 mb-3 p-2 rounded-md bg-transparent">
                  {getStatusDisplay()!.icon}
                  <div className="flex-1">
                    <p className="text-sm font-medium text-slate-900">{getStatusDisplay()!.text}</p>
                    <p className="text-xs text-slate-900">{getStatusDisplay()!.description}</p>
                  </div>
                </div>}
              
              {/* Audio error div */}
              {audioError && <div className="flex items-center space-x-2 mb-3 p-2 bg-red-50 rounded-md">
                  <AlertCircle className="h-4 w-4 text-red-600" />
                  <div className="flex-1">
                    <p className="text-sm text-red-600">Audio indisponible</p>
                  </div>
                  <Button size="sm" variant="outline" onClick={handleAudioRéessayer} className="text-red-600 border-red-300 hover:bg-red-50">
                    <RefreshCw className="h-4 w-4 mr-1" />
                    Réessayer
                  </Button>
                </div>}
              
              <div className="mb-3 space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="audio-speaker-mode" className="text-xs font-medium text-gray-700">Locuteurs</Label>
                  <Select value={speakerMode} onValueChange={(value) => setSpeakerMode(value as 'one' | 'two')} disabled={!hasProcessedSource || isGenerating || currentStatus === 'generating' || isAutoRefreshing}>
                    <SelectTrigger id="audio-speaker-mode" className="h-9 bg-white">
                      <SelectValue placeholder="Choisir le nombre de locuteurs" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="one">1 locuteur</SelectItem>
                      <SelectItem value="two">2 locuteurs</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className={`grid gap-3 ${speakerMode === 'two' ? 'grid-cols-2' : 'grid-cols-1'}`}>
                  <div className="space-y-1.5">
                    <Label htmlFor="audio-voice-1-select" className="text-xs font-medium text-gray-700">{speakerMode === 'two' ? 'Voix du locuteur 1' : 'Voix'}</Label>
                    <div className="flex gap-2">
                      <Select value={selectedVoice1} onValueChange={setSelectedVoice1} disabled={!hasProcessedSource || isGenerating || currentStatus === 'generating' || isAutoRefreshing}>
                        <SelectTrigger id="audio-voice-1-select" className="h-9 bg-white">
                          <SelectValue placeholder="Choisir une voix" />
                        </SelectTrigger>
                        <SelectContent>
                          {voiceOptions.map(voice => <SelectItem key={voice.value} value={voice.value}>{voice.label}</SelectItem>)}
                        </SelectContent>
                      </Select>
                      <Button type="button" size="sm" variant="outline" className="h-9 px-2" onClick={() => handlePreviewVoice(selectedVoice1)} disabled={previewingVoice !== null} title="Prévisualiser cette voix">
                        {previewingVoice === selectedVoice1 ? <Loader2 className="h-4 w-4 animate-spin" /> : <Volume2 className="h-4 w-4" />}
                      </Button>
                    </div>
                  </div>

                  {speakerMode === 'two' && <div className="space-y-1.5">
                    <Label htmlFor="audio-voice-2-select" className="text-xs font-medium text-gray-700">Voix du locuteur 2</Label>
                    <div className="flex gap-2">
                      <Select value={selectedVoice2} onValueChange={setSelectedVoice2} disabled={!hasProcessedSource || isGenerating || currentStatus === 'generating' || isAutoRefreshing}>
                        <SelectTrigger id="audio-voice-2-select" className="h-9 bg-white">
                          <SelectValue placeholder="Choisir une deuxième voix" />
                        </SelectTrigger>
                        <SelectContent>
                          {voiceOptions.map(voice => <SelectItem key={voice.value} value={voice.value}>{voice.label}</SelectItem>)}
                        </SelectContent>
                      </Select>
                      <Button type="button" size="sm" variant="outline" className="h-9 px-2" onClick={() => handlePreviewVoice(selectedVoice2)} disabled={previewingVoice !== null} title="Prévisualiser cette voix">
                        {previewingVoice === selectedVoice2 ? <Loader2 className="h-4 w-4 animate-spin" /> : <Volume2 className="h-4 w-4" />}
                      </Button>
                    </div>
                  </div>}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="audio-duration-select" className="text-xs font-medium text-gray-700">Durée</Label>
                  <Select value={selectedDuration} onValueChange={setSelectedDuration} disabled={!hasProcessedSource || isGenerating || currentStatus === 'generating' || isAutoRefreshing}>
                    <SelectTrigger id="audio-duration-select" className="h-9 bg-white">
                      <SelectValue placeholder="Durée" />
                    </SelectTrigger>
                    <SelectContent>
                      {durationOptions.map(duration => <SelectItem key={duration.value} value={duration.value}>{duration.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="audio-text-model-select" className="text-xs font-medium text-gray-700">Modèle texte</Label>
                  <Select value={selectedTextModel} onValueChange={setSelectedTextModel} disabled={!hasProcessedSource || isGenerating || currentStatus === 'generating' || isAutoRefreshing}>
                    <SelectTrigger id="audio-text-model-select" className="h-9 bg-white">
                      <SelectValue placeholder="Modèle pour écrire le podcast" />
                    </SelectTrigger>
                    <SelectContent>
                      {textModelOptions.map(model => <SelectItem key={model.value} value={model.value}>{model.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <p className="text-[11px] text-gray-500">Ce modèle écrit le script; les voix TTS restent séparées.</p>
                </div>
              </div>

              <div className="flex space-x-2">
                <Button size="sm" onClick={handleGénérerAudio} disabled={isGenerating || currentStatus === 'generating' || !hasProcessedSource || isAutoRefreshing} className="flex-1 text-white bg-slate-900 hover:bg-slate-800">
                  {isGenerating || currentStatus === 'generating' ? <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Génération...
                    </> : 'Générer'}
                </Button>
              </div>
            </Card>}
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
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1.5">
                  <Label htmlFor="regen-style-select" className="text-xs font-medium text-gray-700">Style image</Label>
                  <Select value={selectedVideoStyle} onValueChange={setSelectedVideoStyle} disabled={isRegeneratingSlide || currentSlide.status === 'regenerating'}>
                    <SelectTrigger id="regen-style-select" className="h-9 bg-white">
                      <SelectValue placeholder="Style" />
                    </SelectTrigger>
                    <SelectContent>
                      {videoStyleOptions.map(style => <SelectItem key={style.value} value={style.value}>{style.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="regen-aspect-select" className="text-xs font-medium text-gray-700">Format image</Label>
                  <Select value={selectedVideoAspect} onValueChange={(value) => setSelectedVideoAspect(value as 'landscape' | 'portrait')} disabled={isRegeneratingSlide || currentSlide.status === 'regenerating'}>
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
                  <Select value={selectedImageProvider} onValueChange={(value) => setSelectedImageProvider(value as 'auto' | 'lens' | 'local' | 'fal')} disabled={isRegeneratingSlide || currentSlide.status === 'regenerating'}>
                    <SelectTrigger id="regen-provider-select" className="h-9 bg-white">
                      <SelectValue placeholder="Moteur" />
                    </SelectTrigger>
                    <SelectContent>
                      {imageProviderOptions.map(provider => <SelectItem key={provider.value} value={provider.value}>{provider.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="regen-fal-model-select" className="text-xs font-medium text-gray-700">Modèle FAL</Label>
                  <Select value={selectedFalModel} onValueChange={(value) => setSelectedFalModel(value as 'flux-schnell' | 'flux-dev' | 'nano-banana')} disabled={isRegeneratingSlide || currentSlide.status === 'regenerating' || selectedImageProvider === 'local' || selectedImageProvider === 'lens'}>
                    <SelectTrigger id="regen-fal-model-select" className="h-9 bg-white">
                      <SelectValue placeholder="Modèle FAL" />
                    </SelectTrigger>
                    <SelectContent>
                      {falModelOptions.map(model => <SelectItem key={model.value} value={model.value}>{model.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="regen-image-steps-select" className="text-xs font-medium text-gray-700">Qualité</Label>
                  <Select value={selectedImageSteps} onValueChange={setSelectedImageSteps} disabled={isRegeneratingSlide || currentSlide.status === 'regenerating'}>
                    <SelectTrigger id="regen-image-steps-select" className="h-9 bg-white">
                      <SelectValue placeholder="Steps" />
                    </SelectTrigger>
                    <SelectContent>
                      {imageStepOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <Button size="sm" variant="outline" onClick={handleRegenerateCurrentSlide} disabled={isRegeneratingSlide || currentSlide.status === 'pending_regeneration' || currentSlide.status === 'regenerating' || !editedSlideDescription.trim()} className="w-full">
                {isRegeneratingSlide || currentSlide.status === 'pending_regeneration' || currentSlide.status === 'regenerating' ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Régénération...</> : <><RefreshCw className="h-4 w-4 mr-2" />Régénérer cette image maintenant</>}
              </Button>
              <Button size="sm" variant="outline" onClick={handleAnimateCurrentSlide} disabled={isAnimatingSlide || currentSlide.motion_status === 'generating' || currentSlide.status !== 'ready' || !currentSlide.image_url} className="w-full">
                {isAnimatingSlide || currentSlide.motion_status === 'generating' ? <><Loader2 className="h-4 w-4 mr-2 animate-spin" />Création image→vidéo...</> : <><Video className="h-4 w-4 mr-2" />Créer une vidéo courte pour cette image</>}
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
              Style : {videoStyleOptions.find(option => option.value === notebook.video_overview_style)?.label || 'Illustration'} · Format : {videoAspectOptions.find(option => option.value === notebook.video_overview_aspect)?.label || 'Paysage 16:9'}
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
                  <Label htmlFor="fal-model-select" className="text-xs font-medium text-gray-700">Modèle FAL</Label>
                  <Select value={selectedFalModel} onValueChange={(value) => setSelectedFalModel(value as 'flux-schnell' | 'flux-dev' | 'nano-banana')} disabled={videoSettingsLocked || selectedImageProvider === 'local' || selectedImageProvider === 'lens'}>
                    <SelectTrigger id="fal-model-select" className="h-9 bg-white">
                      <SelectValue placeholder="Modèle FAL" />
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
                Auto essaie d’abord Flux2 local, puis le modèle FAL sélectionné si le local échoue.
              </p>}

              {selectedImageProvider === 'lens' && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md p-2">
                Lens est instable sur cette machine : à utiliser seul, une image à la fois. Évite pendant une génération vidéo.
              </p>}

              {selectedSlideAnimationMode === 'loop_i2v' && <p className="text-xs text-gray-500">
                Chaque image sera animée par FAL image-to-video en court clip, puis le clip sera répété pour remplir la durée de sa slide. Si l’animation échoue, la slide reste une image fixe.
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
