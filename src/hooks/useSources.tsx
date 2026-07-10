
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { useNotebookGeneration } from './useNotebookGeneration';
import { useEffect } from 'react';

export const useSources = (notebookId?: string) => {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { generateNotebookContentAsync } = useNotebookGeneration();

  const isSourceCancelledOrMissing = async (sourceId: string) => {
    const { data, error } = await supabase
      .from('sources')
      .select('processing_status')
      .eq('id', sourceId)
      .maybeSingle();

    if (error) {
      console.warn('Unable to confirm source status before generation:', error);
      return true;
    }

    const activeStatuses = ['pending', 'uploading', 'processing'];
    return !data || !activeStatuses.includes(data.processing_status);
  };

  const {
    data: sources = [],
    isLoading,
    error,
  } = useQuery({
    queryKey: ['sources', notebookId],
    queryFn: async () => {
      if (!notebookId) return [];
      
      const { data, error } = await supabase
        .from('sources')
        .select('*')
        .eq('notebook_id', notebookId)
        .order('created_at', { ascending: false });

      if (error) throw error;

      const staleCutoffMs = Date.now() - 5 * 60 * 1000;
      const staleSources = (data || []).filter((source: any) =>
        ['uploading', 'processing', 'pending'].includes(source?.processing_status) &&
        new Date(source.updated_at || source.created_at).getTime() < staleCutoffMs
      );

      if (staleSources.length > 0) {
        await Promise.all(staleSources.map(async (source: any) => {
          const metadata = {
            ...(source.metadata || {}),
            autoFailedAt: new Date().toISOString(),
            autoFailReason: 'Traitement bloqué ou webhook n8n terminé sans callback',
          };
          const { error: updateError } = await supabase
            .from('sources')
            .update({ processing_status: 'failed', metadata } as any)
            .eq('id', source.id)
            .in('processing_status', ['uploading', 'processing', 'pending']);
          if (updateError) {
            console.warn('Unable to mark stale source as failed:', source.id, updateError);
          }
        }));

        return (data || []).map((source: any) =>
          staleSources.some((stale: any) => stale.id === source.id)
            ? {
                ...source,
                processing_status: 'failed',
                metadata: {
                  ...(source.metadata || {}),
                  autoFailReason: 'Traitement bloqué ou webhook n8n terminé sans callback',
                },
              }
            : source
        );
      }

      return data;
    },
    enabled: !!notebookId,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const currentSources = (query.state.data as any[] | undefined) || [];
      const hasActiveProcessing = currentSources.some(source =>
        ['uploading', 'processing', 'pending'].includes(source?.processing_status)
      );
      return hasActiveProcessing ? 5000 : false;
    },
    refetchIntervalInBackground: true,
  });

  // Set up Realtime subscription for sources table
  useEffect(() => {
    if (!notebookId || !user) return;

    console.log('Setting up Realtime subscription for sources table, notebook:', notebookId);

    const channel = supabase
      .channel('sources-changes')
      .on(
        'postgres_changes',
        {
          event: '*', // Listen to all events (INSERT, UPDATE, DELETE)
          schema: 'public',
          table: 'sources',
          filter: `notebook_id=eq.${notebookId}`
        },
        (payload: any) => {
          console.log('Realtime: Sources change received:', payload);
          
          // Update the query cache based on the event type
          queryClient.setQueryData(['sources', notebookId], (oldSources: any[] = []) => {
            switch (payload.eventType) {
              case 'INSERT':
                // Add new source if it doesn't already exist
                const newSource = payload.new as any;
                const existsInsert = oldSources.some(source => source.id === newSource?.id);
                if (existsInsert) {
                  console.log('Source already exists, skipping INSERT:', newSource?.id);
                  return oldSources;
                }
                console.log('Adding new source to cache:', newSource);
                return [newSource, ...oldSources];
                
              case 'UPDATE':
                // Update existing source
                const updatedSource = payload.new as any;
                console.log('Updating source in cache:', updatedSource?.id);
                return oldSources.map(source => 
                  source.id === updatedSource?.id ? updatedSource : source
                );
                
              case 'DELETE':
                // Remove deleted source
                const deletedSource = payload.old as any;
                console.log('Removing source from cache:', deletedSource?.id);
                return oldSources.filter(source => source.id !== deletedSource?.id);
                
              default:
                console.log('Unknown event type:', payload.eventType);
                return oldSources;
            }
          });

          // Keep the notebook list in sync too, so the page/header updates when
          // transcription completion changes related notebook state.
          queryClient.invalidateQueries({ queryKey: ['notebooks', user.id] });
        }
      )
      .subscribe((status) => {
        console.log('Realtime subscription status for sources:', status);
      });

    return () => {
      console.log('Cleaning up Realtime subscription for sources');
      supabase.removeChannel(channel);
    };
  }, [notebookId, user, queryClient]);

  const addSource = useMutation({
    mutationFn: async (sourceData: {
      notebookId: string;
      title: string;
      type: 'pdf' | 'text' | 'website' | 'youtube' | 'audio';
      content?: string;
      url?: string;
      file_path?: string;
      file_size?: number;
      processing_status?: string;
      metadata?: any;
    }) => {
      if (!user) throw new Error('User not authenticated');

      const { data, error } = await supabase
        .from('sources')
        .insert({
          notebook_id: sourceData.notebookId,
          title: sourceData.title,
          type: sourceData.type,
          content: sourceData.content,
          url: sourceData.url,
          file_path: sourceData.file_path,
          file_size: sourceData.file_size,
          processing_status: sourceData.processing_status,
          metadata: sourceData.metadata || {},
        })
        .select()
        .single();

      if (error) throw error;

      const staleCutoffMs = Date.now() - 5 * 60 * 1000;
      const staleSources = (data || []).filter((source: any) =>
        ['uploading', 'processing', 'pending'].includes(source?.processing_status) &&
        new Date(source.updated_at || source.created_at).getTime() < staleCutoffMs
      );

      if (staleSources.length > 0) {
        await Promise.all(staleSources.map(async (source: any) => {
          const metadata = {
            ...(source.metadata || {}),
            autoFailedAt: new Date().toISOString(),
            autoFailReason: 'Traitement bloqué ou webhook n8n terminé sans callback',
          };
          const { error: updateError } = await supabase
            .from('sources')
            .update({ processing_status: 'failed', metadata } as any)
            .eq('id', source.id)
            .in('processing_status', ['uploading', 'processing', 'pending']);
          if (updateError) {
            console.warn('Unable to mark stale source as failed:', source.id, updateError);
          }
        }));

        return (data || []).map((source: any) =>
          staleSources.some((stale: any) => stale.id === source.id)
            ? {
                ...source,
                processing_status: 'failed',
                metadata: {
                  ...(source.metadata || {}),
                  autoFailReason: 'Traitement bloqué ou webhook n8n terminé sans callback',
                },
              }
            : source
        );
      }

      return data;
    },
    onSuccess: async (newSource) => {
      console.log('Source added successfully:', newSource);
      
      // The Realtime subscription will handle updating the cache
      // But we still check for first source to trigger generation
      const currentSources = queryClient.getQueryData(['sources', notebookId]) as any[] || [];
      const isFirstSource = currentSources.length === 0;
      
      if (isFirstSource && notebookId) {
        console.log('This is the first source, checking notebook generation status...');
        
        // Check notebook generation status
        const { data: notebook } = await supabase
          .from('notebooks')
          .select('generation_status')
          .eq('id', notebookId)
          .single();
        
        if (notebook?.generation_status === 'pending') {
          const sourceCancelled = await isSourceCancelledOrMissing(newSource.id);
          if (sourceCancelled) {
            console.log('Skipping notebook generation because the source was cancelled or removed:', newSource.id);
            return;
          }

          console.log('Triggering notebook content generation...');
          
          // Determine if we can trigger generation based on source type and available data
          const canGenerate = 
            (newSource.type === 'pdf' && newSource.file_path) ||
            (newSource.type === 'text' && newSource.content) ||
            (newSource.type === 'website' && newSource.url) ||
            (newSource.type === 'youtube' && newSource.url) ||
            (newSource.type === 'audio' && newSource.file_path);
          
          if (canGenerate) {
            try {
              await generateNotebookContentAsync({
                notebookId,
                filePath: newSource.file_path || newSource.url,
                sourceType: newSource.type
              });
            } catch (error) {
              console.error('Failed to generate notebook content:', error);
            }
          } else {
            console.log('Source not ready for generation yet - missing required data');
          }
        }
      }
    },
  });

  const updateSource = useMutation({
    mutationFn: async ({ sourceId, updates }: { 
      sourceId: string; 
      updates: { 
        title?: string;
        file_path?: string;
        processing_status?: string;
      }
    }) => {
      const { data, error } = await supabase
        .from('sources')
        .update(updates)
        .eq('id', sourceId)
        .select()
        .single();

      if (error) throw error;

      const staleCutoffMs = Date.now() - 5 * 60 * 1000;
      const staleSources = (data || []).filter((source: any) =>
        ['uploading', 'processing', 'pending'].includes(source?.processing_status) &&
        new Date(source.updated_at || source.created_at).getTime() < staleCutoffMs
      );

      if (staleSources.length > 0) {
        await Promise.all(staleSources.map(async (source: any) => {
          const metadata = {
            ...(source.metadata || {}),
            autoFailedAt: new Date().toISOString(),
            autoFailReason: 'Traitement bloqué ou webhook n8n terminé sans callback',
          };
          const { error: updateError } = await supabase
            .from('sources')
            .update({ processing_status: 'failed', metadata } as any)
            .eq('id', source.id)
            .in('processing_status', ['uploading', 'processing', 'pending']);
          if (updateError) {
            console.warn('Unable to mark stale source as failed:', source.id, updateError);
          }
        }));

        return (data || []).map((source: any) =>
          staleSources.some((stale: any) => stale.id === source.id)
            ? {
                ...source,
                processing_status: 'failed',
                metadata: {
                  ...(source.metadata || {}),
                  autoFailReason: 'Traitement bloqué ou webhook n8n terminé sans callback',
                },
              }
            : source
        );
      }

      return data;
    },
    onSuccess: async (updatedSource) => {
      // The Realtime subscription will handle updating the cache
      
      if (updatedSource.processing_status === 'cancelled') {
        console.log('Skipping notebook generation because the source is cancelled:', updatedSource.id);
        return;
      }

      // If file_path was added and this is the first source, trigger generation
      if (updatedSource.file_path && notebookId) {
        const sourceCancelled = await isSourceCancelledOrMissing(updatedSource.id);
        if (sourceCancelled) {
          console.log('Skipping notebook generation because the source was cancelled or removed:', updatedSource.id);
          return;
        }

        const currentSources = queryClient.getQueryData(['sources', notebookId]) as any[] || [];
        const isFirstSource = currentSources.length === 1;
        
        if (isFirstSource) {
          const { data: notebook } = await supabase
            .from('notebooks')
            .select('generation_status')
            .eq('id', notebookId)
            .single();
          
          if (notebook?.generation_status === 'pending') {
            console.log('File path updated, triggering notebook content generation...');
            
            try {
              await generateNotebookContentAsync({
                notebookId,
                filePath: updatedSource.file_path,
                sourceType: updatedSource.type
              });
            } catch (error) {
              console.error('Failed to generate notebook content:', error);
            }
          }
        }
      }
    },
  });

  return {
    sources,
    isLoading,
    error,
    addSource: addSource.mutate,
    addSourceAsync: addSource.mutateAsync,
    isAdding: addSource.isPending,
    updateSource: updateSource.mutate,
    isUpdating: updateSource.isPending,
  };
};
