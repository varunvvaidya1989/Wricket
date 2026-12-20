export type PlayerMatchFilter = 'ALL' | 'LIVE' | 'UPCOMING' | 'COMPLETED';

export interface PlayerMatchItem {
  id: string;
  status: string;
  format: string;
  scheduledAt: string;
  tournamentName: string;
  ownTeamName: string;
  opponentName: string;
  ownScore?: string;
  opponentScore?: string;
  result?: 'W' | 'L' | 'T' | 'NR';
  runs?: number;
  balls?: number;
  wickets?: number;
  /** In the team's squad, but not picked in the playing XI. */
  squadOnly?: boolean;
}

export interface RosterMembership { team_id: string; created_at: string }
export interface RosterMatch {
  id: string; team_a_id: string; team_b_id: string; scheduled_at?: string | null; created_at: string;
}

/**
 * The player's team in each match: the side they were picked for, otherwise the
 * side whose squad they belong to. Joining a team later does not add the
 * matches it had already started.
 */
export function ownTeamsByMatch(
  matches: readonly RosterMatch[],
  lineups: readonly { match_id: string; team_id: string }[],
  rosters: readonly RosterMembership[],
  startedAt: ReadonlyMap<string, string>,
  isOver: (match: RosterMatch) => boolean,
): Map<string, { teamId: string; squadOnly: boolean }> {
  const picked = new Map(lineups.map(row => [row.match_id, row.team_id]));
  const own = new Map<string, { teamId: string; squadOnly: boolean }>();
  for (const match of matches) {
    const pickedTeam = picked.get(match.id);
    if (pickedTeam) { own.set(match.id, { teamId: pickedTeam, squadOnly: false }); continue; }
    const start = startedAt.get(match.id) ?? (isOver(match) ? match.scheduled_at ?? match.created_at : undefined);
    const membership = rosters.find(row => (row.team_id === match.team_a_id || row.team_id === match.team_b_id)
      && (!start || Date.parse(row.created_at) <= Date.parse(start)));
    if (membership) own.set(match.id, { teamId: membership.team_id, squadOnly: true });
  }
  return own;
}

export function matchResultForTeam(result: any, teamId?: string): 'W' | 'L' | 'T' | 'NR' {
  const winnerId = result?.winnerTeamId ?? result?.winner_team_id;
  const kind = String(result?.kind ?? result?.result_kind ?? '');
  if (kind === 'TIE' || kind === 'DRAW') return 'T';
  if (!winnerId || kind === 'NO_RESULT') return 'NR';
  return winnerId === teamId ? 'W' : 'L';
}

export function playerMatchCategory(status: string): Exclude<PlayerMatchFilter, 'ALL'> {
  if (['IN_PROGRESS', 'INNINGS_BREAK', 'FOLLOW_ON_DECISION'].includes(status)) return 'LIVE';
  if (['COMPLETED', 'ABANDONED'].includes(status)) return 'COMPLETED';
  return 'UPCOMING';
}

export function comparePlayerMatches(a: PlayerMatchItem, b: PlayerMatchItem): number {
  const order = { LIVE: 0, UPCOMING: 1, COMPLETED: 2 };
  const categoryA = playerMatchCategory(a.status);
  const categoryB = playerMatchCategory(b.status);
  const categoryDifference = order[categoryA] - order[categoryB];
  if (categoryDifference) return categoryDifference;
  const dateDifference = Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt);
  return categoryA === 'COMPLETED' ? -dateDifference : dateDifference;
}
