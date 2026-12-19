import { teamManagementApi } from '@/lib/supabase/teamManagementApi';
import { listCloudTeamPlayers } from '@/lib/supabase/wricketSync';
import { keepCloudTeamPlayers } from '@/lib/wricket/db/syncRepo';

/** Full sync only adds roster rows, so backed-out and moved players are dropped here. */
export async function refreshTeamRoster(teamCloudId: string): Promise<void> {
  await teamManagementApi.hydrateTeamsForScoring([teamCloudId]);
  const roster = await listCloudTeamPlayers([teamCloudId]);
  await keepCloudTeamPlayers(teamCloudId, roster.map(member => member.player_id));
}
