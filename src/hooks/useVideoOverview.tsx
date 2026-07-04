import { useState, useEffect } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useToast } from '@/hooks/use-toast';

export interface GenerateVideoOverviewOptions {
  notebookId: string;
  style?: string;
  aspect?: 'landscape' | 'portrait';
  intervalSeconds?: number;
}

export const useVideoOverview = (notebookId?: string) => {
  const [isGeneratingVideo, setIsGeneratingVideo] = useState(false);
  const [videoGenerationStatus, setVideoGenerationStatus] = useState<string | null>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!notebookId) return;

    const channel = supabase
      .channel('notebook-video-updates')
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

            if (newData.video_overview_generation_status === 'completed' && newData.video_overview_url) {
              setIsGeneratingVideo(false);
              toast({
                title: 'Vidéo prête',
                description: 'La vidéo illustrée est disponible.',
              });
              queryClient.invalidateQueries({ queryKey: ['notebooks'] });
            } else if (newData.video_overview_generation_status === 'failed') {
              setIsGeneratingVideo(false);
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
    mutationFn: async ({ notebookId, style, aspect, intervalSeconds }: GenerateVideoOverviewOptions) => {
      setIsGeneratingVideo(true);
      setVideoGenerationStatus('generating');

      const { data, error } = await supabase.functions.invoke('generate-video-overview', {
        body: {
          notebookId,
          style,
          aspect,
          intervalSeconds,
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

  return {
    generateVideoOverview: (options: GenerateVideoOverviewOptions) => generateVideoOverview.mutate(options),
    isGeneratingVideo: isGeneratingVideo || generateVideoOverview.isPending,
    videoGenerationStatus,
    checkVideoExpiry,
  };
};
