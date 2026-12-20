import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;
const db = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, any>[]> }));
vi.mock('./client', () => ({ getSupabaseClient: () => ({ from: (table: string) => {
  let rows = db.tables[table] ?? [];
  const query: Row = {
    select: () => query, order: () => query,
    eq: (column: string, value: unknown) => { rows = rows.filter(row => row[column] === value); return query; },
    in: (column: string, values: unknown[]) => { rows = rows.filter(row => values.includes(row[column])); return query; },
    range: (start: number, end: number) => { rows = rows.slice(start, end + 1); return query; },
    limit: (count: number) => { rows = rows.slice(0, count); return query; },
    then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve),
  };
  return query;
} }) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {} }));

import { playerMatchesApi } from './playerMatchesApi';
import { sportScoringApi } from './sportScoringApi';

const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}T10:00:00Z`;

describe('My matches', () => {
  beforeEach(() => { db.tables = {}; });

  it('lists quick, friendly and tournament cricket matches for everyone in the squad', async () => {
    const match = (id: string, a: string, b: string, status: string, created: number, extra: Row = {}) =>
      ({ id, team_a_id: a, team_b_id: b, status, created_at: day(created), scheduled_at: null, tournament_id: null, format: 'T20', result: null, ...extra });
    const inning = (match_id: string, batting_team_id: string, created: number) =>
      ({ match_id, sequence: 1, batting_team_id, total_runs: 90, total_wickets: 3, created_at: day(created) });
    db.tables = {
      players: [{ id: 'own', profile_id: 'me' }],
      player_account_links: [{ player_id: 'quick', account_id: 'me' }],
      team_account_members: [{ player_id: 'club', account_id: 'me', status: 'ACTIVE' }],
      team_players: [
        { team_id: 'quick-team', player_id: 'quick', created_at: day(1) },
        { team_id: 'club-team', player_id: 'club', created_at: day(2) },
        { team_id: 'cup-team', player_id: 'own', created_at: day(5) },
        { team_id: 'x', player_id: 'stranger', created_at: day(1) },
      ],
      match_xis: [{ match_id: 'quick-match', team_id: 'quick-team', player_id: 'quick' }],
      matches: [
        match('quick-match', 'quick-team', 'x', 'COMPLETED', 1, { result: { winnerTeamId: 'quick-team' } }),
        match('friendly-bench', 'x', 'club-team', 'COMPLETED', 3, { result: { winnerTeamId: 'x' } }),
        match('cup-next', 'cup-team', 'x', 'SCHEDULED', 4, { tournament_id: 'cup' }),
        match('cup-before-joining', 'cup-team', 'x', 'COMPLETED', 3, { tournament_id: 'cup' }),
        match('not-mine', 'x', 'y', 'COMPLETED', 3),
      ],
      match_innings: [inning('quick-match', 'quick-team', 1), inning('friendly-bench', 'x', 3), inning('cup-before-joining', 'x', 3)],
      teams: ['quick-team', 'club-team', 'cup-team', 'x', 'y'].map(id => ({ id, name: id })),
      tournaments: [{ id: 'cup', name: 'Cup' }],
    };
    const mine = await playerMatchesApi.listMine('me');
    expect(mine.map(item => [item.id, item.ownTeamName, item.opponentName, item.tournamentName, item.result, item.squadOnly])).toEqual([
      ['cup-next', 'cup-team', 'x', 'Cup', undefined, true],
      ['friendly-bench', 'club-team', 'x', 'Independent match', 'L', true],
      ['quick-match', 'quick-team', 'x', 'Independent match', 'W', false],
    ]);
    expect(await playerMatchesApi.listMine('nobody')).toEqual([]);
  });

  it('lists other sports’ matches for players and tournament squads, but keeps squad matches out of stats', async () => {
    const match = (id: string, extra: Row = {}) => ({ id, sport_id: 'badminton', status: 'COMPLETED', created_by: 'scorer', updated_at: day(3), side_a_players: ['A'], side_b_players: ['B'], ...extra });
    db.tables = {
      sport_profiles: [{ id: 'my-profile', account_id: 'me', sport_id: 'badminton' }],
      sport_squad_members: [
        { squad_entry_id: 'my-squad', sport_profile_id: 'my-profile', status: 'ACCEPTED' },
        { squad_entry_id: 'left-squad', sport_profile_id: 'my-profile', status: 'WITHDRAWN' },
      ],
      sport_scoring_match_players: [{ scoring_match_id: 'played', account_id: 'me', side: 0 }],
      sport_scoring_matches: [
        match('played'), match('squad-tie', { entrant_a_id: 'other', entrant_b_id: 'my-squad' }),
        match('left', { entrant_a_id: 'left-squad', entrant_b_id: 'other' }), match('not-mine'),
      ],
    };
    const ids = async (includeSquad: boolean) =>
      (await sportScoringApi.listMine({ sportId: 'badminton', accountId: 'me', includeSquad })).map(item => item.id);
    expect(await ids(true)).toEqual(['played', 'squad-tie']);
    expect(await ids(false)).toEqual(['played']);
  });
});
