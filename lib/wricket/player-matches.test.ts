import { describe, expect, it } from 'vitest';

import { comparePlayerMatches, matchResultForTeam, ownTeamsByMatch, playerMatchCategory, PlayerMatchItem } from './player-matches';

describe('player matches', () => {
  it('groups match lifecycle states for the My Wricket filters', () => {
    expect(playerMatchCategory('IN_PROGRESS')).toBe('LIVE');
    expect(playerMatchCategory('SCHEDULED')).toBe('UPCOMING');
    expect(playerMatchCategory('COMPLETED')).toBe('COMPLETED');
    expect(playerMatchCategory('ABANDONED')).toBe('COMPLETED');
  });

  it('puts live first, upcoming chronologically, and completed most recent first', () => {
    const match = (id: string, status: string, scheduledAt: string): PlayerMatchItem => ({
      id,
      status,
      scheduledAt,
      format: 'T20',
      tournamentName: 'League',
      ownTeamName: 'Mine',
      opponentName: 'Opponent',
    });
    const sorted = [
      match('completed-old', 'COMPLETED', '2026-01-01'),
      match('upcoming-later', 'SCHEDULED', '2026-08-20'),
      match('live', 'IN_PROGRESS', '2026-08-13'),
      match('completed-new', 'COMPLETED', '2026-08-10'),
      match('upcoming-next', 'SETUP', '2026-08-14'),
    ].sort(comparePlayerMatches);
    expect(sorted.map(item => item.id)).toEqual([
      'live',
      'upcoming-next',
      'upcoming-later',
      'completed-new',
      'completed-old',
    ]);
  });
});

describe('matches for everyone in the squad', () => {
  const match = (id: string) => ({ id, team_a_id: 'mine', team_b_id: 'theirs', scheduled_at: null, created_at: '2026-12-10T10:00:00Z' });
  const joined = (created_at: string, team_id = 'mine') => [{ team_id, created_at }];
  const own = (rosters: { team_id: string; created_at: string }[], lineups: { match_id: string; team_id: string }[] = [], start?: string, over = false) =>
    ownTeamsByMatch([match('m')], lineups, rosters, new Map(start ? [['m', start]] : []), () => over).get('m');

  it('includes a squad member who was not picked, on either side', () => {
    expect(own(joined('2026-12-01T00:00:00Z'), [], '2026-12-10T11:00:00Z', true)).toEqual({ teamId: 'mine', squadOnly: true });
    expect(own(joined('2026-12-01T00:00:00Z', 'theirs'))).toEqual({ teamId: 'theirs', squadOnly: true });
  });
  it('prefers the side the player was picked for, even after leaving the squad', () => {
    expect(own(joined('2026-12-01T00:00:00Z'), [{ match_id: 'm', team_id: 'theirs' }])).toEqual({ teamId: 'theirs', squadOnly: false });
    expect(own([], [{ match_id: 'm', team_id: 'mine' }])).toEqual({ teamId: 'mine', squadOnly: false });
  });
  it('leaves out matches that started before the player joined, but keeps upcoming ones', () => {
    expect(own(joined('2026-12-12T00:00:00Z'), [], '2026-12-10T11:00:00Z', true)).toBeUndefined();
    expect(own(joined('2026-12-12T00:00:00Z'), [], undefined, true)).toBeUndefined();
    expect(own(joined('2026-12-12T00:00:00Z'))).toEqual({ teamId: 'mine', squadOnly: true });
  });
  it('reads the result from the side the player belongs to', () => {
    expect(matchResultForTeam({ winnerTeamId: 'mine' }, 'mine')).toBe('W');
    expect(matchResultForTeam({ winner_team_id: 'theirs' }, 'mine')).toBe('L');
    expect(matchResultForTeam({ kind: 'TIE' }, 'mine')).toBe('T');
    expect(matchResultForTeam(null, 'mine')).toBe('NR');
  });
});
