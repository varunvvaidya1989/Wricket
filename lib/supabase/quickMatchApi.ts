import type { QuickTeamInput } from '@/lib/wricket/setup/quickMatch';
import { getSupabaseClient } from './client';

export const quickMatchApi = {
  /** Saves the typed teams together and returns each team's players in typed order. */
  async saveTeams(teams: QuickTeamInput[]): Promise<Record<string, string[]>> {
    const { data, error } = await getSupabaseClient().rpc('save_quick_match_teams', {
      p_teams: teams.map(team => ({
        team_id: team.teamId,
        name: team.name,
        short_name: team.shortName,
        color_hex: team.colorHex,
        players: team.players,
      })),
    });
    if (error) throw new Error(error.message);
    return data as Record<string, string[]>;
  },

  /** Other names organisers used for the signed-in player. */
  async listMyAliases(accountId: string): Promise<string[]> {
    const { data, error } = await getSupabaseClient().from('account_aliases')
      .select('alias').eq('account_id', accountId).order('created_at');
    if (error) throw error;
    return (data ?? []).map(row => row.alias as string);
  },
};
