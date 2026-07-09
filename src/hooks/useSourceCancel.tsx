import { useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useToast } from '@/hooks/use-toast';

export const useSourceCancel = () => {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const cancelSource = useMutation({
    mutationFn: async (sourceId: string) => {
      console.log('Starting source cancel process for:', sourceId);

      const { data: source, error: fetchError } = await supabase
        .from('sources')
        .select('id, title, processing_status')
        .eq('id', sourceId)
        .single();

      if (fetchError) {
        console.error('Error fetching source for cancel:', fetchError);
        throw new Error('Failed to find source');
      }

      if (source.processing_status === 'cancelled') {
        console.log('Source already cancelled:', source.id);
        return source;
      }

      const { data, error } = await supabase
        .from('sources')
        .update({
          processing_status: 'cancelled',
          updated_at: new Date().toISOString(),
        })
        .eq('id', sourceId)
        .select()
        .single();

      if (error) {
        console.error('Error cancelling source:', error);
        throw error;
      }

      console.log('Source cancelled successfully');
      return data;
    },
    onSuccess: (cancelledSource) => {
      console.log('Cancel mutation success, invalidating queries');
      queryClient.invalidateQueries({ queryKey: ['sources'] });
      toast({
        title: 'Source annulée',
        description: `"${cancelledSource?.title || 'Source'}" a été marquée comme annulée.`,
      });
    },
    onError: (error: any) => {
      console.error('Cancel mutation error:', error);

      let errorMessage = 'Impossible d\'annuler la source. Veuillez réessayer.';

      if (error?.code === 'PGRST116') {
        errorMessage = "Source introuvable ou vous n'avez pas les droits nécessaires.";
      } else if (error?.message?.includes('network')) {
        errorMessage = 'Erreur réseau. Vérifiez votre connexion et réessayez.';
      }

      toast({
        title: 'Erreur',
        description: errorMessage,
        variant: 'destructive',
      });
    },
  });

  return {
    cancelSource: cancelSource.mutate,
    isCancelling: cancelSource.isPending,
  };
};
