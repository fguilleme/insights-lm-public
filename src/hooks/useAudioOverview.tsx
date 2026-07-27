
import { useState, useEffect } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useToast } from '@/hooks/use-toast';
import { browserSafeId } from '@/lib/browserSafeId';

export interface GenerateAudioOverviewOptions {
  notebookId: string;
  speakerMode?: 'one' | 'two';
  podcastType?: 'narration' | 'conversation' | 'interview';
  speaker1Voice?: string;
  speaker2Voice?: string;
  textModel?: string;
  // Backwards compatibility with older callers.
  voice?: string;
  durationMinutes?: number;
  voiceClone?: {
    engine: 'qwen-tts-clone' | 'fish-speech-local' | 'xtts-v2' | 'f5-tts';
    name: string;
    samplePath: string;
  };
}

export interface RevoiceAudioOverviewOptions {
  notebookId: string;
  audioHistoryId: string;
  podcastType?: 'narration' | 'conversation' | 'interview';
  speaker1Voice?: string;
  speaker2Voice?: string;
  voice?: string;
  scriptText?: string;
  voiceClone?: {
    engine: 'qwen-tts-clone' | 'fish-speech-local' | 'xtts-v2' | 'f5-tts';
    name: string;
    samplePath: string;
  };
}

export const useAudioOverview = (notebookId?: string) => {
  const [isGenerating, setIsGenerating] = useState(false);
  const [generationStatus, setGenerationStatus] = useState<string | null>(null);
  const [isAutoRefreshing, setIsAutoRefreshing] = useState(false);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const refreshNotebookAudioQueries = () => {
    // The notebook page reads ['notebook', notebookId], while the sidebar/list
    // reads ['notebooks', userId]. Prefix invalidation alone is not reliable
    // enough for the revoice worker path, so refresh both families explicitly.
    queryClient.invalidateQueries({ queryKey: ['notebooks'] });
    if (notebookId) queryClient.invalidateQueries({ queryKey: ['notebook', notebookId] });
    queryClient.refetchQueries({ queryKey: ['notebooks'], type: 'active' });
    if (notebookId) queryClient.refetchQueries({ queryKey: ['notebook', notebookId], type: 'active' });
  };

  // Set up realtime subscription for notebook updates
  useEffect(() => {
    if (!notebookId) return;

    const channelName = `notebook-audio-updates-${notebookId}-${browserSafeId()}`;
    const channel = supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'notebooks',
          filter: `id=eq.${notebookId}`
        },
        (payload) => {
          console.log('Notebook updated:', payload);
          const newData = payload.new as any;
          
          if (newData.audio_overview_generation_status) {
            setGenerationStatus(newData.audio_overview_generation_status);
            
            if (newData.audio_overview_generation_status === 'completed' && newData.audio_overview_url) {
              setIsGenerating(false);
              // Quiet success path: the UI already shows the new audio/history.
              // Avoid toast spam on realtime refreshes and audio selection.
              refreshNotebookAudioQueries();
            } else if (newData.audio_overview_generation_status === 'failed') {
              setIsGenerating(false);
              toast({
                title: "Generation Failed",
                description: "Failed to generate audio overview. Please try again.",
                variant: "destructive",
              });
            }
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [notebookId, toast, queryClient]);

  // Realtime can occasionally miss the completion event on LAN/browser sleep or
  // reconnect. While an audio job is active, poll the notebook row as a quiet
  // fallback so the UI leaves "generating" without a manual page refresh.
  useEffect(() => {
    if (!notebookId || !isGenerating) return;
    let cancelled = false;
    const poll = async () => {
      const { data, error } = await supabase
        .from('notebooks')
        .select('audio_overview_generation_status,audio_overview_url,audio_overview_pending,audio_overview_history')
        .eq('id', notebookId)
        .single();
      if (cancelled || error || !data) return;
      const status = (data as any).audio_overview_generation_status;
      setGenerationStatus(status || null);
      if (status === 'completed' || status === 'failed') {
        setIsGenerating(false);
        refreshNotebookAudioQueries();
      } else {
        refreshNotebookAudioQueries();
      }
    };
    const interval = window.setInterval(poll, 4000);
    poll();
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [notebookId, isGenerating, queryClient]);

  const generateAudioOverview = useMutation({

    mutationFn: async ({ notebookId, voice, speakerMode, podcastType, speaker1Voice, speaker2Voice, textModel, durationMinutes, voiceClone }: GenerateAudioOverviewOptions) => {
      setIsGenerating(true);
      setGenerationStatus('generating');
      
      const { data, error } = await supabase.functions.invoke('generate-audio-overview', {
        body: {
          notebookId,
          voice,
          speakerMode,
          podcastType,
          speaker1Voice,
          speaker2Voice,
          textModel,
          durationMinutes,
          voiceClone
        }
      });

      if (error) {
        console.error('Error starting audio generation:', error);
        throw error;
      }

      return data;
    },
    onSuccess: (data, variables) => {
      console.log('Audio generation started successfully:', data);
    },
    onError: (error) => {
      console.error('Audio generation failed to start:', error);
      setIsGenerating(false);
      setGenerationStatus(null);
      
      toast({
        title: "Failed to Start Generation",
        description: error.message || "Failed to start audio generation. Please try again.",
        variant: "destructive",
      });
    }
  });


  const revoiceAudioOverview = useMutation({
    mutationFn: async ({ notebookId, audioHistoryId, voice, podcastType, speaker1Voice, speaker2Voice, scriptText, voiceClone }: RevoiceAudioOverviewOptions) => {
      setIsGenerating(true);
      setGenerationStatus('generating');

      const { data, error } = await supabase.functions.invoke('revoice-audio-overview', {
        body: {
          notebookId,
          audioHistoryId,
          voice,
          podcastType,
          speaker1Voice,
          speaker2Voice,
          scriptText,
          voiceClone,
        }
      });

      if (error) {
        console.error('Error starting audio revoice:', error);
        throw error;
      }

      return data;
    },
    onSuccess: (data, variables) => {
      console.log('Audio revoice completed successfully:', data, variables);
      refreshNotebookAudioQueries();
    },
    onError: (error) => {
      console.error('Audio revoice failed:', error);
      setIsGenerating(false);
      setGenerationStatus(null);

      toast({
        title: "Revoice impossible",
        description: error.message || "Impossible de resynthétiser cet audio avec une autre voix.",
        variant: "destructive",
      });
    }
  });

  const refreshAudioUrl = useMutation({
    mutationFn: async ({ notebookId, silent = false }: { notebookId: string; silent?: boolean }) => {
      if (!silent) {
        setIsAutoRefreshing(true);
      }

      const { data, error } = await supabase.functions.invoke('refresh-audio-url', {
        body: { notebookId }
      });

      if (error) {
        console.error('Error refreshing audio URL:', error);
        throw error;
      }

      return data;
    },
    onSuccess: (data, variables) => {
      console.log('Audio URL refreshed successfully:', data);
      // Invalidate queries to refresh the UI with new URL
      refreshNotebookAudioQueries();
      
      if (!variables.silent) {
        setIsAutoRefreshing(false);
      }
    },
    onError: (error, variables) => {
      console.error('Failed to refresh audio URL:', error);
      if (!variables.silent) {
        setIsAutoRefreshing(false);
        toast({
          title: "Failed to Refresh URL",
          description: "Unable to refresh the audio URL. Please try again.",
          variant: "destructive",
        });
      }
    }
  });

  const checkAudioExpiry = (expiresAt: string | null): boolean => {
    if (!expiresAt) return true;
    return new Date(expiresAt) <= new Date();
  };

  const autoRefreshIfExpired = async (notebookId: string, expiresAt: string | null) => {
    if (checkAudioExpiry(expiresAt) && !isAutoRefreshing && !refreshAudioUrl.isPending) {
      console.log('Audio URL expired, auto-refreshing...');
      try {
        await refreshAudioUrl.mutateAsync({ notebookId, silent: true });
      } catch (error) {
        console.error('Auto-refresh failed:', error);
      }
    }
  };

  return {
    generateAudioOverview: (options: GenerateAudioOverviewOptions) => generateAudioOverview.mutate(options),
    revoiceAudioOverview: (options: RevoiceAudioOverviewOptions) => revoiceAudioOverview.mutate(options),
    refreshAudioUrl: (notebookId: string) => refreshAudioUrl.mutate({ notebookId }),
    autoRefreshIfExpired,
    isGenerating: isGenerating || generateAudioOverview.isPending || revoiceAudioOverview.isPending,
    isRevoicing: revoiceAudioOverview.isPending,
    isAutoRefreshing,
    generationStatus,
    checkAudioExpiry,
  };
};
