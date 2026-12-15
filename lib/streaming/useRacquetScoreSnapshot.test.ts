import { describe, expect, it, vi } from 'vitest';

import { GUEST_SCORE_COLUMNS, loadGuestRacquetScore } from './useRacquetScoreSnapshot';

vi.mock('@/lib/supabase/client', () => ({ getSupabaseClient: () => { throw new Error('not used'); } }));
vi.mock('@/lib/supabase/sportScoringApi', () => ({ sportScoringApi: {} }));

function fakeClient(result: { data: unknown; error: { message: string } | null }) {
  const calls: string[] = [];
  return {
    calls,
    client: {
      from: (table: 'sport_public_live_snapshots') => {
        calls.push(table);
        return {
          select: (columns: string) => {
            calls.push(columns);
            return { eq: (column: 'scoring_match_id', value: string) => { calls.push(`${column}=${value}`); return { maybeSingle: async () => result }; } };
          },
        };
      },
    },
  };
}

describe('loadGuestRacquetScore', () => {
  it('reads only guest-safe snapshot columns and builds a HEADLINE score', async () => {
    const { client, calls } = fakeClient({ data: { participant_a: 'Sindhu', participant_b: 'Marin', status: 'LIVE', headline_score: '1-1 · 9-7' }, error: null });
    const score = await loadGuestRacquetScore(client, 'ssm-1', 'BADMINTON');
    expect(calls).toEqual(['sport_public_live_snapshots', GUEST_SCORE_COLUMNS, 'scoring_match_id=ssm-1']);
    expect(score).toMatchObject({ detail: 'HEADLINE', sport: 'BADMINTON', status: 'LIVE', rounds: [] });
    expect(score?.sides.map(side => [side.name, side.unitsWon, side.currentScore])).toEqual([['Sindhu', 1, '9'], ['Marin', 1, '7']]);
  });

  it('returns undefined when the match is not public, and throws on errors', async () => {
    await expect(loadGuestRacquetScore(fakeClient({ data: null, error: null }).client, 'x', 'BADMINTON')).resolves.toBeUndefined();
    await expect(loadGuestRacquetScore(fakeClient({ data: null, error: { message: 'boom' } }).client, 'x', 'BADMINTON')).rejects.toThrow('boom');
  });
});
