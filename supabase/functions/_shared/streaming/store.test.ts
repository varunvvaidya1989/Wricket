import { describe, expect, it, vi } from 'vitest';

import { StoreError, createStreamStore, createUserAuth } from './store.mjs';

type Call = { table?: string; rpc?: string; args?: unknown; ops: [string, ...unknown[]][] };

/** Minimal supabase-js stand-in: records each query and resolves with the queued result for its table or RPC. */
function fakeClient(results: Record<string, { data: unknown; error?: unknown }>) {
  const calls: Call[] = [];
  const query = (call: Call, key: string) => {
    const builder: Record<string, unknown> = {};
    for (const op of ['select', 'eq', 'in', 'is', 'lt', 'gte', 'order', 'limit', 'maybeSingle', 'single', 'insert', 'update']) {
      builder[op] = (...args: unknown[]) => { call.ops.push([op, ...args]); return builder; };
    }
    builder.then = (resolve: (value: unknown) => unknown) => resolve({ error: null, ...(results[key] ?? { data: null }) });
    return builder;
  };
  return {
    calls,
    from: vi.fn((table: string) => { const call: Call = { table, ops: [] }; calls.push(call); return query(call, table); }),
    rpc: vi.fn((name: string, args: unknown) => { const call: Call = { rpc: name, args, ops: [] }; calls.push(call); return query(call, name); }),
  };
}

describe('stream store', () => {
  it('keeps the cricket lookups on match_id and get_stream_billing_owner', async () => {
    const client = fakeClient({ get_stream_billing_owner: { data: 'owner-1' } });
    const store = createStreamStore(client);
    await store.findActiveStream('m-1');
    await store.isModerationBlocked('m-1');
    expect(await store.getBillingOwner('m-1')).toBe('owner-1');
    expect(client.calls[0].ops).toContainEqual(['eq', 'match_id', 'm-1']);
    expect(client.calls[1].ops).toContainEqual(['eq', 'match_id', 'm-1']);
    expect(client.calls[2]).toMatchObject({ rpc: 'get_stream_billing_owner', args: { p_match_id: 'm-1' } });
  });

  it('looks up racquet-sport streams by sport_scoring_match_id and the sport billing RPC', async () => {
    const client = fakeClient({ get_stream_billing_owner_for_sport: { data: 'owner-2' } });
    const store = createStreamStore(client);
    await store.findActiveStream('ssm-1', 'BADMINTON');
    await store.isModerationBlocked('ssm-1', 'BADMINTON');
    expect(await store.getBillingOwner('ssm-1', 'BADMINTON')).toBe('owner-2');
    expect(client.calls[0].ops).toContainEqual(['eq', 'sport_scoring_match_id', 'ssm-1']);
    expect(client.calls[1].ops).toContainEqual(['eq', 'sport_scoring_match_id', 'ssm-1']);
    expect(client.calls[2]).toMatchObject({ rpc: 'get_stream_billing_owner_for_sport', args: { p_ssm_id: 'ssm-1' } });
  });

  it('reads a sport match with its sport code and friendly flag', async () => {
    const competition = fakeClient({
      sport_scoring_matches: { data: { id: 'ssm-1', status: 'LIVE', sport_id: 'sport-1', competition_id: 'c-1' } },
      sports: { data: { code: 'BADMINTON' } },
    });
    expect(await createStreamStore(competition).getSportMatch('ssm-1')).toEqual({ id: 'ssm-1', status: 'LIVE', sport: 'BADMINTON', friendly: false });
    expect(competition.calls[1].ops).toContainEqual(['eq', 'id', 'sport-1']);
    const friendly = fakeClient({
      sport_scoring_matches: { data: { id: 'ssm-2', status: 'SCHEDULED', sport_id: 'sport-2', competition_id: null } },
      sports: { data: { code: 'TABLE_TENNIS' } },
    });
    expect(await createStreamStore(friendly).getSportMatch('ssm-2')).toMatchObject({ sport: 'TABLE_TENNIS', friendly: true });
    expect(await createStreamStore(fakeClient({})).getSportMatch('none')).toBeNull();
    await expect(createStreamStore(fakeClient({ sport_scoring_matches: { data: null, error: { message: 'x' } } })).getSportMatch('ssm-1'))
      .rejects.toBeInstanceOf(StoreError);
  });

  it('checks stream permission with the cricket or the sport RPC', async () => {
    const client = fakeClient({ can_stream_cricket_match: { data: true }, can_stream_sport_match: { data: false } });
    const auth = createUserAuth({ url: 'https://x.test', publicKey: 'anon', createClient: () => client });
    expect(await auth.canStream('jwt', 'm-1')).toBe(true);
    expect(await auth.canStream('jwt', 'ssm-1', 'BADMINTON')).toBe(false);
    expect(client.calls.map(call => [call.rpc, call.args])).toEqual([
      ['can_stream_cricket_match', { p_match_id: 'm-1' }],
      ['can_stream_sport_match', { p_ssm_id: 'ssm-1' }],
    ]);
  });
});
