import { getSupabaseClient } from './client';

export const tournamentGuestApi = {
  async search(query: string): Promise<{ id: string; name: string; location: string | null }[]> {
    const { data, error } = await getSupabaseClient().rpc('search_guest_cricket_tournaments', { p_query: query });
    if (error) throw error;
    return data ?? [];
  },
  async isEnabled(tournamentId: string): Promise<boolean> {
    const { data, error } = await getSupabaseClient().from('tournaments')
      .select('guest_viewing').eq('id', tournamentId).single();
    if (error) throw error;
    return data.guest_viewing;
  },
  async setEnabled(tournamentId: string, enabled: boolean): Promise<boolean> {
    const { data, error } = await getSupabaseClient().rpc('set_cricket_tournament_guest_viewing', {
      p_tournament_id: tournamentId, p_enabled: enabled,
    });
    if (error) throw error;
    if (typeof data !== 'boolean') throw new Error('Only the tournament organiser can change guest viewing.');
    return data;
  },
};
