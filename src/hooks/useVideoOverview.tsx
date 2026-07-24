import { useState, useEffect } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useToast } from '@/hooks/use-toast';
import { browserSafeId } from '@/lib/browserSafeId';

export interface GenerateVideoOverviewOptions {
  notebookId: string;
  style?: string;
  customStylePrompt?: string;
  aspect?: 'landscape' | 'portrait';
  intervalSeconds?: number;
  imageSteps?: number;
  imageProvider?: 'auto' | 'lens' | 'local' | 'fal';
  imageModel?: 'flux-dev' | 'gpt-image' | 'grok-imagine' | 'nano-banana';
  slideAnimationMode?: 'still' | 'loop_i2v';
  audioSource?: 'generated' | 'upload';
  importedAudioFile?: File | null;
  audioHistoryId?: string;
}

const getAudioContentType = (file: File): string => {
  const ext = file.name.split('.').pop()?.toLowerCase();
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'wav') return 'audio/wav';
  // M4A is an MPEG-4 audio container. Browsers may report audio/x-m4a;
  // Supabase/storage accepts it too, but audio/mp4 is the safest upload header.
  if (ext === 'm4a') return 'audio/mp4';
  if (ext === 'mp4') return 'audio/mp4';
  if (ext === 'aac') return 'audio/aac';
  return file.type || 'audio/mpeg';
};

const safeFileName = (name: string): string => {
  const ext = name.split('.').pop()?.toLowerCase() || 'audio';
  const base = name
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'audio';
  return `${base}.${ext}`;
};

export const useVideoOverview = (notebookId?: string) => {
  const [isGeneratingVideo, setIsGeneratingVideo] = useState(false);
  const [videoGenerationStatus, setVideoGenerationStatus] = useState<string | null>(null);
  const [videoProgress, setVideoProgress] = useState<string | null>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!notebookId) return;

    const channelName = `notebook-video-updates-${notebookId}-${browserSafeId()}`;
    const channel = supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'notebooks',
          filter: `id=eq.${notebookId}`,
        },
        (payload) => {
          const newData = payload.new as any;
          if (newData.video_overview_generation_status) {
            setVideoGenerationStatus(newData.video_overview_generation_status);
            if (newData.video_overview_progress !== undefined && newData.video_overview_progress !== null) {
              setVideoProgress(newData.video_overview_progress || null);
            }

            if (newData.video_overview_generation_status === 'completed' && newData.video_overview_url) {
              setIsGeneratingVideo(false);
              setVideoProgress(null);
              // Quiet success path: the video card/status already updates live.
              queryClient.invalidateQueries({ queryKey: ['notebooks'] });
            } else if (newData.video_overview_generation_status === 'failed') {
              setIsGeneratingVideo(false);
              setVideoProgress(null);
              toast({
                title: 'Génération vidéo échouée',
                description: 'Impossible de générer la vidéo illustrée.',
                variant: 'destructive',
              });
            }
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [notebookId, queryClient, toast]);

  const generateVideoOverview = useMutation({
    mutationFn: async ({ notebookId, style, customStylePrompt, aspect, intervalSeconds, imageSteps, imageProvider, imageModel, slideAnimationMode = 'still', audioSource = 'generated', importedAudioFile, audioHistoryId }: GenerateVideoOverviewOptions) => {
      setIsGeneratingVideo(true);
      setVideoGenerationStatus('generating');

      let audioPath: string | undefined;
      if (audioSource === 'upload') {
        if (!importedAudioFile) {
          throw new Error('Choisis un fichier audio à importer.');
        }

        const fileName = safeFileName(importedAudioFile.name);
        audioPath = `${notebookId}/imported-video-audio/${Date.now()}-${fileName}`;
        const { error: uploadError } = await supabase.storage
          .from('audio')
          .upload(audioPath, importedAudioFile, {
            cacheControl: '3600',
            contentType: getAudioContentType(importedAudioFile),
            upsert: true,
          });

        if (uploadError) {
          throw uploadError;
        }
      }

      const { data, error } = await supabase.functions.invoke('generate-video-overview', {
        body: {
          notebookId,
          style,
          customStylePrompt,
          aspect,
          intervalSeconds,
          imageSteps,
          imageProvider,
          imageModel,
          slideAnimationMode,
          audioSource,
          audioPath,
          audioHistoryId,
        },
      });

      if (error) {
        throw error;
      }

      return data;
    },
    onError: (error: any) => {
      setIsGeneratingVideo(false);
      setVideoGenerationStatus(null);
      toast({
        title: 'Impossible de lancer la vidéo',
        description: error?.message || 'La génération vidéo n’a pas pu démarrer.',
        variant: 'destructive',
      });
    },
  });

  const checkVideoExpiry = (expiresAt: string | null): boolean => {
    if (!expiresAt) return true;
    return new Date(expiresAt) <= new Date();
  };

  const resetVideoState = () => {
    setIsGeneratingVideo(false);
    setVideoGenerationStatus('failed');
    setVideoProgress(null);
  };

  return {
    generateVideoOverview: (options: GenerateVideoOverviewOptions) => generateVideoOverview.mutate(options),
    isGeneratingVideo: isGeneratingVideo || generateVideoOverview.isPending,
    videoGenerationStatus,
    checkVideoExpiry,
    videoProgress,
    resetVideoState,
  };
};
