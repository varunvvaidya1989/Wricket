import { getSupabaseClient } from './client';
import { personalStatsApi } from './personalStatsApi';
import { readIdChunks, readPages } from './readPages';
import { comparePlayerMatches, matchResultForTeam, ownTeamsByMatch, playerMatchCategory } from '@/lib/wricket/player-matches';
import type { PlayerMatchItem } from '@/lib/wricket/player-matches';

export { comparePlayerMatches, playerMatchCategory } from '@/lib/wricket/player-matches';
export type { PlayerMatchFilter, PlayerMatchItem } from '@/lib/wricket/player-matches';

export const playerMatchesApi = {
  async listMine(accountId: string): Promise<PlayerMatchItem[]> {
    const client = getSupabaseClient();
    const [{ data: links, error: linkError }, { data: players, error: playerError }, { data: members, error: memberError }] = await Promise.all([
      client.from('player_account_links').select('player_id').eq('account_id', accountId),
      client.from('players').select('id').eq('profile_id', accountId),
      client.from('team_account_members').select('player_id').eq('account_id', accountId).eq('status', 'ACTIVE'),
    ]);
    if (linkError && !['PGRST205', '42P01'].includes(linkError.code ?? '')) throw linkError;
    if (playerError) throw playerError;
    if (memberError) throw memberError;
    const playerIds = Array.from(new Set([
      ...(links ?? []).map(row => row.player_id),
      ...(players ?? []).map(row => row.id),
      ...(members ?? []).flatMap(row => row.player_id ? [row.player_id] : []),
    ]));
    if (!playerIds.length) return [];

    const [xis, rosters] = await Promise.all([
      readIdChunks(playerIds, chunk => readPages((start, end) => client.from('match_xis')
        .select('match_id, team_id, player_id').in('player_id', chunk)
        .order('match_id').order('team_id').order('player_id').range(start, end))),
      readIdChunks(playerIds, chunk => readPages((start, end) => client.from('team_players')
        .select('team_id, player_id, created_at').in('player_id', chunk)
        .order('team_id').order('player_id').range(start, end))),
    ]);
    const readMatches = (column: 'id' | 'team_a_id' | 'team_b_id', ids: string[]) =>
      readIdChunks(ids, chunk => readPages((start, end) => client.from('matches')
        .select('id, tournament_id, team_a_id, team_b_id, format, status, scheduled_at, created_at, result')
        .in(column, chunk).order('id').range(start, end)));
    const rosterTeamIds = rosters.map(row => row.team_id);
    const [found, performance] = await Promise.all([
      Promise.all([
        readMatches('id', xis.map(row => row.match_id)),
        readMatches('team_a_id', rosterTeamIds),
        readMatches('team_b_id', rosterTeamIds),
      ]),
      personalStatsApi.getForPlayerIds(playerIds).catch(() => undefined),
    ]);
    const candidates = [...new Map(found.flat().map(match => [match.id, match])).values()];
    if (!candidates.length) return [];
    const innings = await readIdChunks(candidates.map(match => match.id), chunk => readPages((start, end) => client.from('match_innings')
      .select('match_id, sequence, batting_team_id, total_runs, total_wickets, created_at')
      .in('match_id', chunk).order('match_id').order('sequence').range(start, end)));
    const startedAt = new Map(innings.filter(row => row.sequence === 1).map(row => [row.match_id, row.created_at]));
    const statuses = new Map(candidates.map(match => [match.id, match.status]));
    const ownTeams = ownTeamsByMatch(candidates, xis, rosters, startedAt,
      match => playerMatchCategory(statuses.get(match.id) ?? '') === 'COMPLETED');
    const matchRows = candidates.filter(match => ownTeams.has(match.id));

    const [teams, tournaments] = await Promise.all([
      readIdChunks(matchRows.flatMap(match => [match.team_a_id, match.team_b_id]), chunk => readPages((start, end) =>
        client.from('teams').select('id, name').in('id', chunk).order('id').range(start, end))),
      readIdChunks(matchRows.flatMap(match => match.tournament_id ? [match.tournament_id] : []), chunk => readPages((start, end) =>
        client.from('tournaments').select('id, name').in('id', chunk).order('id').range(start, end))),
    ]);
    const teamNames = new Map(teams.map(team => [team.id, team.name]));
    const tournamentNames = new Map(tournaments.map(tournament => [tournament.id, tournament.name]));
    const history = new Map((performance?.history ?? []).map(entry => [entry.matchId, entry]));
    const inningsByMatch = new Map<string, { batting_team_id: string; total_runs: number; total_wickets: number }[]>();
    innings.forEach(row => {
      const current = inningsByMatch.get(row.match_id) ?? [];
      current.push(row);
      inningsByMatch.set(row.match_id, current);
    });

    return matchRows.map(match => {
      const own = ownTeams.get(match.id)!;
      const ownTeamId = own.teamId;
      const opponentId = ownTeamId === match.team_a_id ? match.team_b_id : match.team_a_id;
      const contribution = history.get(match.id);
      const matchInnings = inningsByMatch.get(match.id) ?? [];
      return {
        id: match.id,
        status: match.status,
        format: match.format,
        scheduledAt: String(match.scheduled_at ?? match.created_at),
        tournamentName: tournamentNames.get(match.tournament_id) ?? 'Independent match',
        ownTeamName: teamNames.get(ownTeamId) ?? 'My team',
        opponentName: teamNames.get(opponentId) ?? 'Opponent',
        ownScore: scoreForTeam(matchInnings, ownTeamId),
        opponentScore: scoreForTeam(matchInnings, opponentId),
        result: playerMatchCategory(match.status) === 'COMPLETED' ? matchResultForTeam(match.result, ownTeamId) : undefined,
        squadOnly: own.squadOnly,
        runs: contribution?.runs,
        balls: contribution?.balls,
        wickets: contribution?.wickets,
      } satisfies PlayerMatchItem;
    }).sort(comparePlayerMatches);
  },
};

function scoreForTeam(
  innings: { batting_team_id: string; total_runs: number; total_wickets: number }[],
  teamId?: string,
): string | undefined {
  if (!teamId) return undefined;
  const rows = innings.filter(row => row.batting_team_id === teamId);
  if (!rows.length) return undefined;
  return rows.map(row => `${row.total_runs}/${row.total_wickets}`).join(' & ');
}
