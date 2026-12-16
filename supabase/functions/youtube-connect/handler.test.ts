import { describe, expect, it, vi } from 'vitest';

import { BILLING_OWNER, NOW, connectionRow, fakeAuth, fakeStore, post, read, youtubeRow } from '../_shared/streaming/testing';
import type { YouTubeConnectionRow } from '../_shared/streaming/types.d.mts';
import { sha256Hex } from '../_shared/youtube/crypto.mjs';
import { YouTubeApiError } from '../_shared/youtube/errors.mjs';
import { createYouTubeConnectHandler } from './handler.mjs';

const USER_ID = BILLING_OWNER;

type Pending = Record<string, unknown> & { account_id: string; expired: boolean };

function setup({ row = null as YouTubeConnectionRow | null, enabled = true, fallbackEnabled = true, configured = true, streamRows = [] as ReturnType<typeof youtubeRow>[], claim = 'ok' } = {}) {
  let current = row;
  const pendings: Record<string, Pending> = {};
  const states: Record<string, unknown>[] = [];
  const youtubeStore = {
    createOAuthState: vi.fn(async (state: Record<string, unknown>) => { states.push(state); return NOW.toISOString(); }),
    getConnection: vi.fn(async () => current),
    updateConnection: vi.fn(async (_id: string, patch: Partial<YouTubeConnectionRow>) => { if (current) current = { ...current, ...patch }; }),
    deleteConnection: vi.fn(async () => { const had = Boolean(current); current = null; return had; }),
    claimReadinessCheck: vi.fn(async () => claim),
    takePendingConnection: vi.fn(async (hash: string) => { const found = pendings[hash] ?? null; delete pendings[hash]; return found; }),
    saveConnection: vi.fn(async (input: Record<string, unknown>) => {
      current = connectionRow({ account_id: input.accountId as string, channel_id: input.channelId as string, channel_title: input.channelTitle as string,
        live_ready: input.liveReady as boolean, embed_ready: input.embedReady as boolean, live_blocked: input.liveBlocked as boolean });
      return current.id;
    }),
  };
  const park = async (nonce: string, overrides: Partial<Pending> = {}) => {
    pendings[await sha256Hex(nonce)] = {
      account_id: USER_ID, channel_id: 'UCnewchannel01', channel_title: 'New TV', refresh_token_ciphertext: 'Y2lwaGVydGV4dA==',
      refresh_token_iv: 'aXYxMjM0NTY3OA==', scopes: ['https://www.googleapis.com/auth/youtube.force-ssl'], live_ready: true, embed_ready: false,
      live_blocked: false, expired: false, ...overrides,
    };
  };
  const oauth = {
    consentUrl: vi.fn(({ state, codeChallenge }: { state: string; codeChallenge: string }) => `https://accounts.google.com/o/oauth2/v2/auth?state=${state}&code_challenge=${codeChallenge}`),
    accessToken: vi.fn(async () => 'access-token-secret'),
    revoke: vi.fn(async () => true),
    forget: vi.fn(),
  };
  const api = { insertBroadcast: vi.fn(async () => ({ id: 'probe-0001' })), deleteBroadcast: vi.fn(async () => undefined) };
  const cipher = { decrypt: vi.fn(async () => 'refresh-token-secret') };
  const log = vi.fn();
  const deps = {
    auth: fakeAuth({ userId: USER_ID }), youtubeStore, streamStore: fakeStore(streamRows), now: () => NOW, log,
    youtubeConfig: configured ? { enabled, fallbackEnabled } : null,
    oauth: configured ? oauth : null, api: configured ? api : null, cipher: configured ? cipher : null,
  };
  return { handler: createYouTubeConnectHandler(deps), youtubeStore, oauth, api, cipher, log, states, park };
}

const call = async (handler: ReturnType<typeof setup>['handler'], body: unknown, token: string | null = 'user-jwt') => read(await handler(post(body, { token })));

describe('youtube-connect', () => {
  it('requires a signed-in user and a known action', async () => {
    const { handler } = setup();
    expect((await call(handler, { action: 'status' }, null)).body.code).toBe('UNAUTHENTICATED');
    expect((await call(handler, { action: 'status' }, 'expired')).body.code).toBe('UNAUTHENTICATED');
    expect((await call(handler, { action: 'delete-all' })).body.code).toBe('INVALID_REQUEST');
    expect((await call(handler, { action: 'start', returnTo: 'https://evil.test' })).body.code).toBe('INVALID_REQUEST');
  });

  it('start: stores a hashed one-time state with PKCE and returns a Google consent URL', async () => {
    const { handler, states } = setup();
    const result = await call(handler, { action: 'start', returnTo: 'web' });
    expect(result.status).toBe(200);
    const url = new URL(result.body.url as string);
    expect(url.origin).toBe('https://accounts.google.com');
    const state = url.searchParams.get('state')!;
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(states).toEqual([{ stateHash: await sha256Hex(state), accountId: USER_ID, codeVerifier: expect.stringMatching(/^[A-Za-z0-9_-]{64}$/), returnTo: 'web' }]);
    expect(JSON.stringify(states)).not.toContain(state);
    expect(result.body.expiresAt).toBe('2026-12-14T10:10:00.000Z');
  });

  it('start is refused with YOUTUBE_UNAVAILABLE when YouTube is switched off or not configured', async () => {
    for (const options of [{ enabled: false }, { configured: false }]) {
      const { handler, youtubeStore } = setup(options);
      expect(await call(handler, { action: 'start' })).toMatchObject({ status: 409, body: { code: 'YOUTUBE_UNAVAILABLE' } });
      expect(youtubeStore.createOAuthState).not.toHaveBeenCalled();
    }
  });

  it('status: the caller\'s connection with service and fallback availability, never tokens', async () => {
    const { handler } = setup({ row: connectionRow({ embed_ready: false }) });
    const result = await call(handler, { action: 'status' });
    expect(result.body).toEqual({
      status: 'CONNECTED', channelId: 'UCclubtv0001', channelTitle: 'Club TV', liveReady: true, embedReady: false, liveBlocked: false,
      connectedAt: '2026-12-01T00:00:00.000Z', serviceAvailable: true, fallbackAvailable: true,
    });
    expect(JSON.stringify(result.body)).not.toMatch(/Y2lwaGVy|aXYx|secret/);
    expect((await call(setup().handler, { action: 'status' })).body).toEqual({ status: 'NOT_CONNECTED', serviceAvailable: true, fallbackAvailable: true });
    expect((await call(setup({ enabled: false }).handler, { action: 'status' })).body).toMatchObject({ serviceAvailable: false, fallbackAvailable: false });
    expect((await call(setup({ fallbackEnabled: false }).handler, { action: 'status' })).body).toMatchObject({ serviceAvailable: true, fallbackAvailable: false });
    const full = Array.from({ length: 8 }, (_, i) => youtubeRow({ id: `00000000-0000-4000-8000-00000000e10${i}`, status: 'LIVE' }));
    expect((await call(setup({ streamRows: full }).handler, { action: 'status' })).body).toMatchObject({ fallbackAvailable: false });
  });

  it('refresh: re-runs the readiness check and stores it', async () => {
    const { handler, youtubeStore, api } = setup({ row: connectionRow({ embed_ready: false }) });
    const result = await call(handler, { action: 'refresh' });
    expect(api.insertBroadcast).toHaveBeenCalledWith('access-token-secret', expect.objectContaining({ privacyStatus: 'unlisted', enableEmbed: true }));
    expect(youtubeStore.updateConnection).toHaveBeenCalledWith(connectionRow().id, { live_ready: true, embed_ready: true, live_blocked: false });
    expect(result.body).toMatchObject({ status: 'CONNECTED', embedReady: true });
    expect(JSON.stringify(result.body)).not.toContain('access-token-secret');
  });

  it('refresh: a refused token means NEEDS_RECONNECT; other failures are 502', async () => {
    const refused = setup({ row: connectionRow() });
    refused.oauth.accessToken.mockRejectedValueOnce(new YouTubeApiError(400, 'invalid_grant'));
    expect((await call(refused.handler, { action: 'refresh' })).body).toMatchObject({ status: 'NEEDS_RECONNECT' });
    const down = setup({ row: connectionRow() });
    down.api.insertBroadcast.mockRejectedValueOnce(new YouTubeApiError(403, 'quotaExceeded'));
    expect(await call(down.handler, { action: 'refresh' })).toMatchObject({ status: 502, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(JSON.stringify(down.log.mock.calls)).not.toMatch(/secret/);
    expect((await call(setup().handler, { action: 'refresh' })).body).toMatchObject({ status: 'NOT_CONNECTED' });
  });

  it('refresh is throttled per connection', async () => {
    for (const [claim, text] of [['too_soon', /minute/], ['daily_limit', /20 times/]] as const) {
      const t = setup({ row: connectionRow(), claim });
      expect(await call(t.handler, { action: 'refresh' })).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED', error: expect.stringMatching(text) } });
      expect(t.api.insertBroadcast).not.toHaveBeenCalled();
      expect(t.oauth.accessToken).not.toHaveBeenCalled();
    }
  });

  it('complete: activates the parked connection for the same account and an unused nonce', async () => {
    const nonce = 'N'.repeat(43);
    const t = setup({ row: connectionRow() });
    await t.park(nonce);
    const result = await call(t.handler, { action: 'complete', nonce });
    expect(result).toMatchObject({ status: 200, body: { status: 'CONNECTED', channelId: 'UCnewchannel01', channelTitle: 'New TV', embedReady: false, serviceAvailable: true } });
    expect(t.youtubeStore.saveConnection).toHaveBeenCalledWith(expect.objectContaining({ accountId: USER_ID, channelId: 'UCnewchannel01', ciphertext: 'Y2lwaGVydGV4dA==' }));
    // One-time.
    expect(await call(t.handler, { action: 'complete', nonce })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
    expect(t.youtubeStore.saveConnection).toHaveBeenCalledTimes(1);
  });

  it('complete: refuses another account or an expired nonce, discarding and revoking the parked token', async () => {
    const nonce = 'M'.repeat(43);
    for (const overrides of [{ account_id: '00000000-0000-4000-8000-0000000000a9' }, { expired: true }]) {
      const t = setup();
      await t.park(nonce, overrides);
      expect(await call(t.handler, { action: 'complete', nonce })).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
      expect(t.youtubeStore.saveConnection).not.toHaveBeenCalled();
      expect(t.oauth.revoke).toHaveBeenCalledWith('refresh-token-secret');
      expect(t.youtubeStore.takePendingConnection).toHaveBeenCalledTimes(1);
    }
    const t = setup();
    expect((await call(t.handler, { action: 'complete' })).body.code).toBe('INVALID_REQUEST');
    expect((await call(t.handler, { action: 'complete', nonce: 'short' })).body.code).toBe('INVALID_REQUEST');
    expect((await call(setup({ enabled: false }).handler, { action: 'complete', nonce })).body.code).toBe('YOUTUBE_UNAVAILABLE');
  });

  it('disconnect: revokes at Google, forgets the cached token and deletes the row, even if revoking fails', async () => {
    const { handler, oauth, youtubeStore } = setup({ row: connectionRow() });
    expect((await call(handler, { action: 'disconnect' })).body).toEqual({ status: 'NOT_CONNECTED', serviceAvailable: true, fallbackAvailable: true });
    expect(oauth.revoke).toHaveBeenCalledWith('refresh-token-secret');
    expect(oauth.forget).toHaveBeenCalledTimes(1);
    expect(youtubeStore.deleteConnection).toHaveBeenCalledWith(USER_ID);

    const failing = setup({ row: connectionRow() });
    failing.oauth.revoke.mockRejectedValueOnce(new YouTubeApiError(0, 'network'));
    expect((await call(failing.handler, { action: 'disconnect' })).body).toMatchObject({ status: 'NOT_CONNECTED' });
    expect(failing.youtubeStore.deleteConnection).toHaveBeenCalled();
    expect(JSON.stringify(failing.log.mock.calls)).not.toContain('refresh-token-secret');

    // Switched off: still deletes (and revokes when the secrets exist).
    const off = setup({ row: connectionRow(), enabled: false });
    await call(off.handler, { action: 'disconnect' });
    expect(off.oauth.revoke).toHaveBeenCalled();
    expect(off.youtubeStore.deleteConnection).toHaveBeenCalled();
  });

  it('complete revokes the replaced grant only when the channel changes', async () => {
    const t = setup({ row: connectionRow({ channel_id: 'UColdchannel1' }) });
    await t.park('N'.repeat(43));
    await call(t.handler, { action: 'complete', nonce: 'N'.repeat(43) });
    expect(t.oauth.revoke).toHaveBeenCalledTimes(1);
    expect(t.cipher.decrypt).toHaveBeenCalledWith(expect.anything(), connectionRow().account_id);

    const same = setup({ row: connectionRow({ channel_id: 'UCnewchannel01' }) });
    await same.park('N'.repeat(43));
    await call(same.handler, { action: 'complete', nonce: 'N'.repeat(43) });
    expect(same.oauth.revoke).not.toHaveBeenCalled();
  });

  it('disconnect ends the active streams of the connection before revoking', async () => {
    const live = youtubeRow({ status: 'LIVE', started_at: '2026-12-14T09:00:00.000Z', youtube_channel_kind: 'ORGANISER', youtube_connection_id: connectionRow().id });
    const t = setup({ row: connectionRow(), streamRows: [live] });
    await call(t.handler, { action: 'disconnect' });
    expect(live).toMatchObject({ status: 'ENDED', end_reason: 'USER', replay_url: `https://www.youtube.com/watch?v=${live.youtube_video_id}` });
    expect(t.oauth.revoke).toHaveBeenCalled();
  });
});
