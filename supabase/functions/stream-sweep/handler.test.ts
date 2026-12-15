import { describe, expect, it } from 'vitest';

import { ProviderError } from '../_shared/streaming/cloudflare.mjs';
import { BILLING_OWNER, INPUT, NOW, fakeCloudflare, fakeStore, read, streamRow, usageRow } from '../_shared/streaming/testing';
import type { StreamRow, SweepDeps } from '../_shared/streaming/types.d.mts';
import { createStreamSweepHandler, isExpired } from './handler.mjs';

const SECRET = 's'.repeat(40);
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();
const id = (n: number) => `00000000-0000-4000-8000-0000000000e${n}`;

function setup(rows: StreamRow[], overrides: Partial<SweepDeps> = {}) {
  const store = fakeStore(rows);
  const cloudflare = fakeCloudflare();
  const handler = createStreamSweepHandler({ store, cloudflare, sweepSecret: SECRET, now: () => NOW, ...overrides });
  return { store, cloudflare, handler };
}

const sweep = (token: string | null = SECRET, method = 'POST') => new Request('https://example.test/stream-sweep', {
  method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(method === 'POST' ? { body: '{}' } : {}),
});

describe('stream-sweep authentication', () => {
  it('rejects missing or wrong credentials before reading anything', async () => {
    const { handler, store } = setup([]);
    for (const token of [null, 'user-jwt', 's'.repeat(39), `${SECRET}x`]) {
      expect(await read(await handler(sweep(token)))).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    }
    expect((await handler(sweep(SECRET, 'GET'))).status).toBe(405);
    expect(store.listSweepCandidates).not.toHaveBeenCalled();
  });

  it('fails closed when the secret is missing or too short, or providers are not configured', async () => {
    for (const overrides of [{ sweepSecret: null }, { sweepSecret: 'short' }, { cloudflare: null }, { store: null }]) {
      expect(await read(await setup([], overrides).handler(sweep()))).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    }
  });
});

describe('stream-sweep expiry', () => {
  it('ends abandoned RECONNECTING, never-connected CREATED and over-length streams after disabling the input', async () => {
    const rows = [
      streamRow({ id: id(1), status: 'RECONNECTING', status_changed_at: ago(181), started_at: ago(600) }),
      streamRow({ id: id(2), status: 'CREATED', created_at: ago(901), provider_input_id: 'a'.repeat(32) }),
      streamRow({ id: id(3), status: 'LIVE', started_at: ago(361 * 60), provider_input_id: 'b'.repeat(32) }),
      streamRow({ id: id(4), status: 'CREATED', created_at: ago(901), provider_input_id: null, playback_url: null }),
    ];
    const { handler, store, cloudflare } = setup(rows);
    expect(await read(await handler(sweep()))).toEqual({ status: 200, body: { checked: 4, ended: 4, skipped: 0, failed: 0 } });
    expect(store.rows.map(row => row.status)).toEqual(['ENDED', 'ENDED', 'ENDED', 'ENDED']);
    expect(store.rows.every(row => row.ended_at === NOW.toISOString())).toBe(true);
    expect(cloudflare.disableLiveInput).toHaveBeenCalledTimes(3);
    expect(cloudflare.disableLiveInput).toHaveBeenCalledWith(INPUT, { streamId: id(1), matchId: rows[0].match_id, requireSignedURLs: true });
    expect(store.rows.every(row => row.end_reason === 'EXPIRED')).toBe(true);
  });

  it('leaves healthy and recently changed streams alone', async () => {
    const rows = [
      streamRow({ id: id(1), status: 'RECONNECTING', status_changed_at: ago(170), started_at: ago(600) }),
      streamRow({ id: id(2), status: 'CREATED', created_at: ago(600) }),
      streamRow({ id: id(3), status: 'LIVE', started_at: ago(359 * 60) }),
      streamRow({ id: id(4), status: 'ENDED', ended_at: ago(5000), created_at: ago(9000) }),
    ];
    const { handler, store, cloudflare } = setup(rows);
    expect(await read(await handler(sweep()))).toMatchObject({ status: 200, body: { ended: 0 } });
    expect(store.rows.map(row => row.status)).toEqual(['RECONNECTING', 'CREATED', 'LIVE', 'ENDED']);
    expect(cloudflare.disableLiveInput).not.toHaveBeenCalled();
  });

  it('skips a stream that reconnected after the candidate list was read', async () => {
    const row = streamRow({ status: 'RECONNECTING', status_changed_at: ago(400) });
    const { handler, store, cloudflare } = setup([row]);
    store.getStream.mockImplementationOnce(async () => ({ ...row, status: 'LIVE', status_changed_at: NOW.toISOString() }));
    expect(await read(await handler(sweep()))).toMatchObject({ body: { checked: 1, ended: 0, skipped: 1 } });
    expect(cloudflare.disableLiveInput).not.toHaveBeenCalled();
  });

  it('leaves the row for the next run when Cloudflare is unreachable, then ends it', async () => {
    const { handler, store, cloudflare } = setup([streamRow({ status: 'RECONNECTING', status_changed_at: ago(400) })]);
    cloudflare.disableLiveInput.mockRejectedValueOnce(new ProviderError(0));
    expect(await read(await handler(sweep()))).toMatchObject({ status: 200, body: { ended: 0, failed: 1 } });
    expect(store.rows[0].status).toBe('RECONNECTING');
    expect(await read(await handler(sweep()))).toMatchObject({ body: { ended: 1, failed: 0 } });
    expect(store.rows[0].status).toBe('ENDED');
    expect(await read(await handler(sweep()))).toMatchObject({ body: { checked: 0, ended: 0 } });
  });

  it('reports a store failure as 503 so the next run retries', async () => {
    const { handler, store } = setup([]);
    store.listSweepCandidates.mockRejectedValueOnce(new Error('db down'));
    expect(await read(await handler(sweep()))).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
  });

  it('never treats ended streams as expired', () => {
    expect(isExpired(streamRow({ status: 'FAILED', ended_at: ago(1), started_at: ago(999_999) }), NOW)).toBe(false);
  });
});

describe('stream-sweep allowance and batching', () => {
  it('ends live streams whose account is past allowance plus grace, with ALLOWANCE', async () => {
    const rows = [
      streamRow({ id: id(1), status: 'LIVE', started_at: ago(3600) }),
      streamRow({ id: id(2), status: 'RECONNECTING', status_changed_at: ago(10), started_at: ago(3600), provider_input_id: 'c'.repeat(32) }),
    ];
    const { handler, store, cloudflare } = setup(rows);
    store.listOverBudgetStreamIds.mockResolvedValue([id(1), id(2)]);
    store.getUsage.mockResolvedValue(usageRow(606));
    expect(await read(await handler(sweep()))).toEqual({ status: 200, body: { checked: 2, ended: 2, skipped: 0, failed: 0 } });
    expect(store.rows.map(row => [row.status, row.end_reason])).toEqual([['ENDED', 'ALLOWANCE'], ['ENDED', 'ALLOWANCE']]);
    expect(store.getUsage).toHaveBeenCalledWith(BILLING_OWNER);
    expect(cloudflare.disableLiveInput).toHaveBeenCalledTimes(2);
  });

  it('re-checks the allowance and skips a stream that is back within it', async () => {
    const { handler, store, cloudflare } = setup([streamRow({ status: 'LIVE', started_at: ago(3600) })]);
    store.listOverBudgetStreamIds.mockResolvedValue([streamRow().id]);
    store.getUsage.mockResolvedValue(usageRow(605));
    expect(await read(await handler(sweep()))).toMatchObject({ body: { checked: 1, ended: 0, skipped: 1 } });
    expect(cloudflare.disableLiveInput).not.toHaveBeenCalled();
  });

  it('handles up to 100 rows per run with at most 5 in flight', async () => {
    const rows = Array.from({ length: 120 }, (_, n) => streamRow({
      id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, status: 'RECONNECTING', status_changed_at: ago(400),
      provider_input_id: `input${String(n).padStart(8, '0')}`,
    }));
    const { handler, store, cloudflare } = setup(rows);
    let inFlight = 0;
    let peak = 0;
    cloudflare.disableLiveInput.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight -= 1;
    });
    expect(await read(await handler(sweep()))).toMatchObject({ status: 200, body: { checked: 100, ended: 100 } });
    expect(store.listSweepCandidates).toHaveBeenCalledWith(expect.any(Object), 100);
    expect(store.listOverBudgetStreamIds).toHaveBeenCalledWith(100);
    expect(peak).toBe(5);
    expect(await read(await handler(sweep()))).toMatchObject({ body: { checked: 20, ended: 20 } });
  });
});
