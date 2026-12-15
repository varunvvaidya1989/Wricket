import { describe, expect, it, vi } from 'vitest';

import { loadLiveVideoMatchIds } from './useMatchStream';

vi.mock('@/lib/supabase/client', () => ({ getSupabaseClient: () => { throw new Error('not used'); } }));

function fakeClient(result: { data: unknown; error: unknown }) {
  const calls: { select?: string; idColumn?: string; ids?: readonly string[]; statuses?: readonly string[] } = {};
  const client = {
    from: (table: 'match_streams') => {
      expect(table).toBe('match_streams');
      return {
        select: (columns: string) => {
          calls.select = columns;
          return {
            in: (column: string, ids: readonly string[]) => {
              calls.idColumn = column;
              calls.ids = ids;
              return { in: async (_status: 'status', statuses: readonly string[]) => { calls.statuses = statuses; return result; } };
            },
          };
        },
      };
    },
  };
  return { client, calls };
}

describe('loadLiveVideoMatchIds', () => {
  it('looks cricket matches up by match_id', async () => {
    const { client, calls } = fakeClient({ data: [{ match_id: 'c1' }], error: null });
    const live = await loadLiveVideoMatchIds(client, ['c1', 'c2'], 'CRICKET');
    expect(calls).toEqual({ select: 'match_id', idColumn: 'match_id', ids: ['c1', 'c2'], statuses: ['LIVE', 'RECONNECTING'] });
    expect([...live!]).toEqual(['c1']);
  });

  it('looks racquet matches up by sport_scoring_match_id', async () => {
    const { client, calls } = fakeClient({ data: [{ sport_scoring_match_id: 's1' }, { sport_scoring_match_id: null }], error: null });
    const live = await loadLiveVideoMatchIds(client, ['s1', 's2'], 'BADMINTON');
    expect(calls.select).toBe('sport_scoring_match_id');
    expect(calls.idColumn).toBe('sport_scoring_match_id');
    expect([...live!]).toEqual(['s1']);
  });

  it('returns undefined on error so the last badges stay', async () => {
    const { client } = fakeClient({ data: null, error: { message: 'offline' } });
    await expect(loadLiveVideoMatchIds(client, ['s1'], 'BADMINTON')).resolves.toBeUndefined();
  });
});
