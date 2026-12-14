import { useCallback, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { useAuth } from '@/components/providers/AuthProvider';
import { tournamentOrganisersApi, type TournamentAccess } from '@/lib/supabase/tournamentOrganisersApi';

export function useTournamentAccess(tournamentId?: string) {
  const { session } = useAuth();
  const accountId = session?.user.id;
  const [result, setResult] = useState<{
    tournamentId: string; accountId: string; access: TournamentAccess; error?: string;
  }>();
  const [revision, setRevision] = useState(0);
  const retry = useCallback(() => setRevision(value => value + 1), []);
  useFocusEffect(useCallback(() => {
    let active = true;
    setResult(undefined);
    if (tournamentId && accountId) {
      void tournamentOrganisersApi.access(tournamentId).then(access => {
        if (active) setResult({ tournamentId, accountId, access });
      }).catch(() => {
        if (active) setResult({ tournamentId, accountId, access: null, error: 'Could not check organiser access. Reconnect and try again.' });
      });
    }
    return () => { active = false; };
  }, [accountId, tournamentId, revision]));
  const current = result?.tournamentId === tournamentId && result?.accountId === accountId ? result : undefined;
  return { access: current?.access ?? null, loading: Boolean(tournamentId && accountId && !current), error: current?.error, retry };
}
