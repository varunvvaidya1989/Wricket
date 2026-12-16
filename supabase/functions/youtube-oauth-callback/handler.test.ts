import { describe, expect, it, vi } from 'vitest';

import { NOW } from '../_shared/streaming/testing';
import { YOUTUBE_SCOPE } from '../_shared/youtube/constants.mjs';
import { sha256Hex } from '../_shared/youtube/crypto.mjs';
import { YouTubeApiError } from '../_shared/youtube/errors.mjs';
import { createYouTubeOAuthCallbackHandler } from './handler.mjs';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const STATE = 'S'.repeat(43);

function setup({ returnTo = 'native', scopes = [YOUTUBE_SCOPE], refreshToken = 'refresh-token-secret' as string | null } = {}) {
  const pending: Record<string, unknown> = {};
  const youtubeStore = {
    consumeOAuthState: vi.fn(async (hash: string) => {
      if (pending[hash]) { const value = pending[hash]; delete pending[hash]; return value; }
      return null;
    }),
    savePendingConnection: vi.fn(async () => NOW.toISOString()),
  };
  const oauth = {
    exchangeCode: vi.fn(async () => ({ accessToken: 'access-token-secret', refreshToken, scopes })),
    revoke: vi.fn(async () => true),
  };
  const api = {
    channelsMine: vi.fn(async (): Promise<{ id: string; title: string } | null> => ({ id: 'UCclubtv0001', title: 'Club TV' })),
    insertBroadcast: vi.fn(async () => ({ id: 'probe-0001' })),
    deleteBroadcast: vi.fn(async () => undefined),
  };
  const cipher = { encrypt: vi.fn(async () => ({ ciphertext: 'Y2lwaGVydGV4dA==', iv: 'aXYxMjM0NTY3OA==' })) };
  const log = vi.fn();
  const handler = createYouTubeOAuthCallbackHandler({
    youtubeStore, oauth, api, cipher, log, now: () => NOW,
    youtubeConfig: { enabled: true, webReturnUrl: 'https://sportstageapp.expo.app/account' },
  });
  const arm = async () => { pending[await sha256Hex(STATE)] = { account_id: ACCOUNT, code_verifier: 'v'.repeat(64), return_to: returnTo }; };
  const visit = (query: string) => handler(new Request(`https://api.test/functions/v1/youtube-oauth-callback?${query}`));
  return { handler, youtubeStore, oauth, api, cipher, log, arm, visit };
}

describe('youtube-oauth-callback', () => {
  it('exchanges the code, parks the encrypted token as pending with a one-time nonce, and returns to the app', async () => {
    const t = setup();
    await t.arm();
    const response = await t.visit(`state=${STATE}&code=auth-code-1&scope=x`);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(`${location.protocol}//${location.host}`).toBe('sportstage://youtube-connected');
    expect(location.searchParams.get('status')).toBe('connected');
    const nonce = location.searchParams.get('nonce')!;
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(t.oauth.exchangeCode).toHaveBeenCalledWith('auth-code-1', 'v'.repeat(64));
    expect(t.cipher.encrypt).toHaveBeenCalledWith('refresh-token-secret', ACCOUNT);
    expect(t.youtubeStore.savePendingConnection).toHaveBeenCalledWith({
      accountId: ACCOUNT, nonceHash: await sha256Hex(nonce), channelId: 'UCclubtv0001', channelTitle: 'Club TV', ciphertext: 'Y2lwaGVydGV4dA==', iv: 'aXYxMjM0NTY3OA==',
      scopes: [YOUTUBE_SCOPE], liveReady: true, embedReady: true, liveBlocked: false,
    });
    expect(JSON.stringify(t.youtubeStore.savePendingConnection.mock.calls)).not.toContain(nonce);
    expect(t.api.deleteBroadcast).toHaveBeenCalledWith('access-token-secret', 'probe-0001');
    expect(JSON.stringify([t.log.mock.calls, response.headers.get('location')])).not.toMatch(/secret|auth-code/);
  });

  it('sends web users back to the account page and reports readiness', async () => {
    const t = setup({ returnTo: 'web' });
    t.api.insertBroadcast.mockRejectedValueOnce(new YouTubeApiError(400, 'invalidEmbedSetting'));
    await t.arm();
    expect((await t.visit(`state=${STATE}&code=c`)).headers.get('location')).toMatch(/^https:\/\/sportstageapp\.expo\.app\/account\?youtube=embed_not_ready&nonce=[A-Za-z0-9_-]{43}$/);
    for (const [reason, status] of [['liveStreamingNotEnabled', 'not_live_enabled'], ['livePermissionBlocked', 'blocked'], ['quotaExceeded', 'check_failed']]) {
      const u = setup();
      u.api.insertBroadcast.mockRejectedValueOnce(new YouTubeApiError(403, reason));
      await u.arm();
      expect((await u.visit(`state=${STATE}&code=c`)).headers.get('location')).toMatch(new RegExp(`^sportstage://youtube-connected[?]status=${status}&nonce=[A-Za-z0-9_-]{43}$`));
      expect(u.youtubeStore.savePendingConnection).toHaveBeenCalledWith(expect.objectContaining({ liveBlocked: status === 'blocked' }));
    }
  });

  it('refuses unknown, expired and replayed states without redirecting', async () => {
    const t = setup();
    expect((await t.visit('code=c')).status).toBe(400);
    expect((await t.visit(`state=${STATE}&code=c`)).status).toBe(400);
    await t.arm();
    expect((await t.visit(`state=${STATE}&code=c`)).status).toBe(302);
    const replay = await t.visit(`state=${STATE}&code=c`);
    expect(replay.status).toBe(400);
    expect(replay.headers.get('location')).toBeNull();
    expect(await replay.text()).toMatch(/expired or was already used/);
    expect(t.oauth.exchangeCode).toHaveBeenCalledTimes(1);
  });

  it('handles a cancelled consent, missing YouTube scope, missing channel and exchange failure', async () => {
    const cancelled = setup();
    await cancelled.arm();
    expect((await cancelled.visit(`state=${STATE}&error=access_denied`)).headers.get('location')).toBe('sportstage://youtube-connected?status=cancelled');
    expect(cancelled.oauth.exchangeCode).not.toHaveBeenCalled();

    const scope = setup({ scopes: ['openid'] });
    await scope.arm();
    expect((await scope.visit(`state=${STATE}&code=c`)).headers.get('location')).toBe('sportstage://youtube-connected?status=missing_scope');
    expect(scope.oauth.revoke).toHaveBeenCalledWith('refresh-token-secret');
    expect(scope.youtubeStore.savePendingConnection).not.toHaveBeenCalled();

    const noChannel = setup();
    noChannel.api.channelsMine.mockResolvedValueOnce(null);
    await noChannel.arm();
    expect((await noChannel.visit(`state=${STATE}&code=c`)).headers.get('location')).toBe('sportstage://youtube-connected?status=no_channel');

    const failed = setup();
    failed.oauth.exchangeCode.mockRejectedValueOnce(new YouTubeApiError(400, 'invalid_grant'));
    await failed.arm();
    expect((await failed.visit(`state=${STATE}&code=c`)).headers.get('location')).toBe('sportstage://youtube-connected?status=error');

    const noRefresh = setup({ refreshToken: null });
    await noRefresh.arm();
    expect((await noRefresh.visit(`state=${STATE}&code=c`)).headers.get('location')).toBe('sportstage://youtube-connected?status=error');
    expect(noRefresh.youtubeStore.savePendingConnection).not.toHaveBeenCalled();
  });

  it('answers 405 to non-GET and 503 when YouTube is off', async () => {
    const t = setup();
    expect((await t.handler(new Request('https://api.test/cb', { method: 'POST' }))).status).toBe(405);
    const off = createYouTubeOAuthCallbackHandler({ youtubeStore: null, youtubeConfig: null, oauth: null, api: null, cipher: null });
    expect((await off(new Request(`https://api.test/cb?state=${STATE}&code=c`))).status).toBe(503);
  });
});
