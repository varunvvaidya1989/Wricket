import { getSupabaseClient } from './client';

export type TournamentAccess = 'OWNER' | 'ADMIN' | null;

export interface TournamentOrganiser {
  account_id: string;
  display_name: string;
  role: 'OWNER' | 'ADMIN';
}

export interface OrganiserSearchResult {
  account_id: string;
  display_name: string;
  is_assigned: boolean;
}

export const tournamentOrganisersApi = {
  async access(tournamentId: string): Promise<TournamentAccess> {
    const { data, error } = await getSupabaseClient().rpc('get_cricket_tournament_access', {
      p_tournament_id: tournamentId,
    });
    if (error) throw error;
    return data === 'OWNER' || data === 'ADMIN' ? data : null;
  },

  async list(tournamentId: string): Promise<TournamentOrganiser[]> {
    const { data, error } = await getSupabaseClient().rpc('list_cricket_tournament_organisers', {
      p_tournament_id: tournamentId,
    });
    if (error) throw error;
    return data ?? [];
  },

  async search(tournamentId: string, query: string): Promise<OrganiserSearchResult[]> {
    const { data, error } = await getSupabaseClient().rpc('search_cricket_tournament_organisers', {
      p_tournament_id: tournamentId, p_query: query.trim(),
    });
    if (error) throw error;
    return data ?? [];
  },

  async setAccess(tournamentId: string, accountId: string, enabled: boolean): Promise<void> {
    const { error } = await getSupabaseClient().rpc('set_cricket_tournament_organiser', {
      p_tournament_id: tournamentId, p_account_id: accountId, p_enabled: enabled,
    });
    if (error) throw error;
  },
};
