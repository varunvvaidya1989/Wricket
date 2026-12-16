import { describe, expect, it, vi } from 'vitest';

import { YOUTUBE_SPOILER_DELAY_MS, type YouTubeLatency } from '../../../../lib/streaming/contract';
import { connectionRow } from '../streaming/testing';
import { readYouTubeConfig } from './config.mjs';
import { STREAM_PROVIDERS, YOUTUBE_LATENCIES, YOUTUBE_OAUTH_SCOPES } from './constants.mjs';
import { createTokenCipher, parseTokenKey, pkceChallenge, randomToken, sha256Hex, toBase64 } from './crypto.mjs';
import { YouTubeApiError } from './errors.mjs';
import { createGoogleOAuth, createYouTubeApi } from './google.mjs';
import { createYouTubeLive } from './live.mjs';
import { youtubeTitle } from './provision.mjs';
import { checkLiveReadiness, readinessStatus } from './readiness.mjs';

const KEY = toBase64(new Uint8Array(32).fill(7));
const env = (values: Record<string, string>) => (name: string) => values[name];
const BASE_ENV = {
  YOUTUBE_CLIENT_ID: 'client-id', YOUTUBE_CLIENT_SECRET: 'client-secret', YOUTUBE_REDIRECT_URI: 'https://api.test/functions/v1/youtube-oauth-callback',
  YOUTUBE_TOKEN_KEY: KEY, YOUTUBE_ENABLED: 'true',
};

type Fetcher = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
/** Fake Google: each call answers with the next queued [status, body]. */
function google(...answers: [number, unknown][]) {
  const fetcher = vi.fn<Fetcher>(async () => {
    const [status, body] = answers.shift() ?? [500, null];
    return new Response(body === null ? '' : JSON.stringify(body), { status });
  });
  return fetcher;
}
const apiError = (status: number, reason: string) => [status, { error: { code: status, message: 'secret detail', errors: [{ reason, message: 'secret detail' }] } }] as [number, unknown];

describe('contract mirror', () => {
  it('matches the contract providers and latencies', () => {
    expect(STREAM_PROVIDERS).toEqual(['CLOUDFLARE', 'YOUTUBE']);
    expect([...YOUTUBE_LATENCIES].sort()).toEqual((Object.keys(YOUTUBE_SPOILER_DELAY_MS) as YouTubeLatency[]).sort());
    expect(YOUTUBE_OAUTH_SCOPES).toEqual(['https://www.googleapis.com/auth/youtube.force-ssl']);
  });
});

describe('config', () => {
  it('needs every core secret, an https redirect and a 32-byte key', () => {
    expect(readYouTubeConfig(env(BASE_ENV))).toMatchObject({ enabled: true, fallbackEnabled: false, fallbackRefreshToken: null });
    for (const missing of ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET', 'YOUTUBE_REDIRECT_URI', 'YOUTUBE_TOKEN_KEY']) {
      expect(readYouTubeConfig(env({ ...BASE_ENV, [missing]: '' }))).toBeNull();
    }
    expect(readYouTubeConfig(env({ ...BASE_ENV, YOUTUBE_REDIRECT_URI: 'http://api.test/cb' }))).toBeNull();
    expect(readYouTubeConfig(env({ ...BASE_ENV, YOUTUBE_TOKEN_KEY: toBase64(new Uint8Array(16)) }))).toBeNull();
  });

  it('is switched off unless YOUTUBE_ENABLED is true; fallback needs the flag and the token', () => {
    expect(readYouTubeConfig(env({ ...BASE_ENV, YOUTUBE_ENABLED: '' }))?.enabled).toBe(false);
    expect(readYouTubeConfig(env({ ...BASE_ENV, YOUTUBE_FALLBACK_ENABLED: 'true' }))?.fallbackEnabled).toBe(false);
    expect(readYouTubeConfig(env({ ...BASE_ENV, YOUTUBE_FALLBACK_REFRESH_TOKEN: 'fallback-token' }))?.fallbackEnabled).toBe(false);
    expect(readYouTubeConfig(env({ ...BASE_ENV, YOUTUBE_FALLBACK_ENABLED: 'TRUE', YOUTUBE_FALLBACK_REFRESH_TOKEN: 'fallback-token' })))
      .toMatchObject({ fallbackEnabled: true, fallbackRefreshToken: 'fallback-token' });
  });
});

describe('crypto', () => {
  it('round-trips a refresh token bound to its account, never storing plaintext', async () => {
    const cipher = createTokenCipher(parseTokenKey(KEY)!);
    const sealed = await cipher.encrypt('1//refresh-token', 'account-a');
    expect(JSON.stringify(sealed)).not.toContain('refresh-token');
    expect(await cipher.decrypt(sealed, 'account-a')).toBe('1//refresh-token');
    await expect(cipher.decrypt(sealed, 'account-b')).rejects.toThrow(/could not be decrypted/);
    const other = createTokenCipher(new Uint8Array(32).fill(9));
    await expect(other.decrypt(sealed, 'account-a')).rejects.toThrow(/could not be decrypted/);
    expect((await cipher.encrypt('1//refresh-token', 'account-a')).iv).not.toBe(sealed.iv);
  });

  it('makes random states, hashes and PKCE challenges', async () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(randomToken());
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    // RFC 7636 appendix B.
    expect(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('Google OAuth', () => {
  const oauth = (fetcher: Fetcher, clock = () => 0) => createGoogleOAuth({ clientId: 'cid', clientSecret: 'csecret', redirectUri: 'https://api.test/cb', fetcher, clock });

  it('builds the consent URL with offline access, forced consent, granted scopes and PKCE', () => {
    const url = new URL(oauth(google()).consentUrl({ state: 'state-1', codeChallenge: 'challenge-1' }));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'cid', redirect_uri: 'https://api.test/cb', response_type: 'code',
      scope: 'https://www.googleapis.com/auth/youtube.force-ssl', access_type: 'offline', prompt: 'consent',
      include_granted_scopes: 'true', state: 'state-1', code_challenge: 'challenge-1', code_challenge_method: 'S256',
    });
  });

  it('exchanges the code with the secret and verifier and reports granted scopes', async () => {
    const fetcher = google([200, { access_token: 'at', refresh_token: 'rt', scope: 'openid https://www.googleapis.com/auth/youtube.force-ssl', expires_in: 3599 }]);
    expect(await oauth(fetcher).exchangeCode('code-1', 'verifier-1')).toEqual({
      accessToken: 'at', refreshToken: 'rt', scopes: ['openid', 'https://www.googleapis.com/auth/youtube.force-ssl'],
    });
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/token');
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      client_id: 'cid', client_secret: 'csecret', grant_type: 'authorization_code', code: 'code-1', redirect_uri: 'https://api.test/cb', code_verifier: 'verifier-1',
    });
  });

  it('caches access tokens in memory until shortly before expiry', async () => {
    let now = 0;
    const fetcher = google([200, { access_token: 'at-1', expires_in: 3600 }], [200, { access_token: 'at-2', expires_in: 3600 }]);
    const client = oauth(fetcher, () => now);
    expect(await client.accessToken('k', 'rt')).toBe('at-1');
    now = 3_000_000;
    expect(await client.accessToken('k', 'rt')).toBe('at-1');
    now = 3_550_000;
    expect(await client.accessToken('k', 'rt')).toBe('at-2');
    client.forget('k');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('turns a refused refresh token into invalid_grant without the response body', async () => {
    const error = await oauth(google([400, { error: 'invalid_grant', error_description: 'secret detail' }])).accessToken('k', 'rt').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(YouTubeApiError);
    expect(error).toMatchObject({ reason: 'invalid_grant', status: 400 });
    expect(String((error as Error).message)).not.toMatch(/secret detail|rt/);
  });

  it('keeps unknown Google reasons out of messages and logs', async () => {
    const error = await oauth(google([400, { error: 'weird reason with <html>' }])).accessToken('k', 'rt').catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: 'other' });
    expect(String((error as Error).message)).toBe('YouTube oauth.refresh failed (400 other)');
    expect(new YouTubeApiError(403, 'livePermissionBlocked', 'liveBroadcasts.insert').message).toBe('YouTube liveBroadcasts.insert failed (403 livePermissionBlocked)');
  });

  it('revokes, treating an already invalid token as done', async () => {
    expect(await oauth(google([200, {}])).revoke('rt')).toBe(true);
    expect(await oauth(google([400, { error: 'invalid_token' }])).revoke('rt')).toBe(true);
    expect(await oauth(google([503, null])).revoke('rt')).toBe(false);
  });
});

describe('YouTube API', () => {
  it('inserts a public, embeddable, auto-starting broadcast and logs quota units only', async () => {
    const log = vi.fn();
    const fetcher = google([200, { id: 'video-0001' }]);
    const api = createYouTubeApi({ fetcher, log });
    expect(await api.insertBroadcast('access-token', {
      title: 'A vs B · Cup · SportStage', description: 'd', scheduledStartTime: '2026-12-14T10:01:00.000Z', privacyStatus: 'public', madeForKids: true, latency: 'ultraLow',
    })).toEqual({ id: 'video-0001' });
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toBe('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet%2Cstatus%2CcontentDetails');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer access-token');
    expect(JSON.parse(String(init?.body))).toEqual({
      snippet: { title: 'A vs B · Cup · SportStage', description: 'd', scheduledStartTime: '2026-12-14T10:01:00.000Z' },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: true },
      contentDetails: {
        enableEmbed: true, enableDvr: true, recordFromStart: true, enableAutoStart: true, enableAutoStop: false,
        latencyPreference: 'ultraLow', monitorStream: { enableMonitorStream: false },
      },
    });
    expect(log).toHaveBeenCalledWith('youtube.quota', { call: 'liveBroadcasts.insert', units: 1 });
    expect(JSON.stringify(log.mock.calls)).not.toContain('access-token');
  });

  it('creates RTMP streams with variable resolution and reads the RTMPS ingest', async () => {
    const fetcher = google([200, { id: 'stream-0001' }],
      [200, { items: [{ cdn: { ingestionInfo: { rtmpsIngestionAddress: 'rtmps://a.rtmps.youtube.com/live2', streamName: 'key-1' } } }] }],
      [200, { items: [] }]);
    const api = createYouTubeApi({ fetcher });
    await api.insertStream('t', { title: 'x' });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      cdn: { ingestionType: 'rtmp', resolution: 'variable', frameRate: 'variable' }, contentDetails: { isReusable: false },
    });
    expect(await api.getStreamIngest('t', 'stream-0001')).toEqual({ rtmpsUrl: 'rtmps://a.rtmps.youtube.com/live2', streamKey: 'key-1' });
    await expect(api.getStreamIngest('t', 'stream-0001')).rejects.toMatchObject({ reason: 'liveStreamNotFound' });
  });

  it('maps Google errors to their reason, never the body', async () => {
    const api = createYouTubeApi({ fetcher: google(apiError(403, 'livePermissionBlocked')) });
    const error = await api.transition('t', 'video-0001', 'complete').catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'YouTubeApiError', status: 403, reason: 'livePermissionBlocked', call: 'liveBroadcasts.transition' });
    expect(String((error as Error).message)).not.toContain('secret detail');
    const offline = createYouTubeApi({ fetcher: async () => { throw new Error('offline'); } });
    await expect(offline.channelsMine('t')).rejects.toMatchObject({ status: 0, reason: 'network' });
  });

  it('lists broadcast lifecycles by id', async () => {
    const fetcher = google([200, { items: [{ id: 'video-0001', status: { lifeCycleStatus: 'live' }, snippet: { actualStartTime: '2026-12-14T09:50:00Z' } }] }]);
    expect(await createYouTubeApi({ fetcher }).listBroadcasts('t', ['video-0001', 'video-0002'])).toEqual([
      { id: 'video-0001', lifeCycleStatus: 'live', actualStartTime: '2026-12-14T09:50:00Z', actualEndTime: null },
    ]);
    expect(new URL(String(fetcher.mock.calls[0][0])).searchParams.get('id')).toBe('video-0001,video-0002');
  });
});

describe('readiness check', () => {
  const run = (...answers: [number, unknown][]) => checkLiveReadiness(createYouTubeApi({ fetcher: google(...answers) }), 't', { now: new Date('2026-12-14T10:00:00Z') });

  it('classifies the throwaway broadcast result', async () => {
    expect(await run([200, { id: 'probe-0001' }], [204, null])).toEqual({ liveReady: true, embedReady: true, liveBlocked: false });
    expect(await run(apiError(400, 'invalidEmbedSetting'))).toEqual({ liveReady: true, embedReady: false, liveBlocked: false });
    expect(await run(apiError(403, 'liveStreamingNotEnabled'))).toEqual({ liveReady: false, embedReady: false, liveBlocked: false });
    expect(await run(apiError(403, 'livePermissionBlocked'))).toEqual({ liveReady: false, embedReady: false, liveBlocked: true });
    expect(await run(apiError(403, 'insufficientLivePermissions'))).toEqual({ liveReady: false, embedReady: false, liveBlocked: true });
    await expect(run(apiError(403, 'quotaExceeded'))).rejects.toMatchObject({ reason: 'quotaExceeded' });
    // A failed clean-up does not change the answer.
    expect(await run([200, { id: 'probe-0001' }], apiError(403, 'liveBroadcastDeletionNotAllowed'))).toEqual({ liveReady: true, embedReady: true, liveBlocked: false });
  });

  it('creates an unlisted embeddable probe and deletes it', async () => {
    const fetcher = google([200, { id: 'probe-0001' }], [204, null]);
    await checkLiveReadiness(createYouTubeApi({ fetcher }), 't', { now: new Date('2026-12-14T10:00:00Z') });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ status: { privacyStatus: 'unlisted' }, contentDetails: { enableEmbed: true } });
    expect(fetcher.mock.calls[1][1]?.method).toBe('DELETE');
    expect(readinessStatus({ liveReady: true, embedReady: false, liveBlocked: false })).toBe('embed_not_ready');
  });
});

describe('YouTube live', () => {
  function live({ connection = connectionRow(), fallbackRefreshToken = 'fallback-rt' as string | null } = {}) {
    const store = {
      getConnection: vi.fn(async () => connection), getConnectionById: vi.fn(async () => connection),
      updateConnection: vi.fn(async () => undefined),
    };
    const oauth = { accessToken: vi.fn(async (key: string) => `access-for-${key.split(':')[0]}`) };
    const cipher = { decrypt: vi.fn(async () => 'organiser-rt') };
    const api = {
      insertBroadcast: vi.fn(async () => ({ id: 'video-0001' })), insertStream: vi.fn(async () => ({ id: 'stream-0001' })),
      bind: vi.fn(async () => undefined), deleteBroadcast: vi.fn(async () => undefined), deleteStream: vi.fn(async () => undefined),
      transition: vi.fn(async () => undefined), getStreamIngest: vi.fn(), listBroadcasts: vi.fn(async (_t: string, ids: string[]) => ids.map(id => ({ id, lifeCycleStatus: 'live' }))),
    };
    const youtube = createYouTubeLive({ config: { enabled: true, fallbackEnabled: Boolean(fallbackRefreshToken), fallbackRefreshToken }, oauth, api, store, cipher } as never);
    return { youtube, store, oauth, cipher, api };
  }
  const options = { title: 't', description: 'd', madeForKids: false, latency: 'low', scheduledStartTime: '2026-12-14T10:01:00Z' };

  it('uses the fallback secret for SportStage and the decrypted connection token for organisers', async () => {
    const { youtube, oauth, cipher } = live();
    await youtube.createLive({ kind: 'SPORTSTAGE' }, options);
    expect(oauth.accessToken).toHaveBeenLastCalledWith('fallback', 'fallback-rt');
    await youtube.createLive({ kind: 'ORGANISER', connectionId: connectionRow().id }, options);
    expect(cipher.decrypt).toHaveBeenCalledWith({ ciphertext: connectionRow().refresh_token_ciphertext, iv: connectionRow().refresh_token_iv }, connectionRow().account_id);
    expect(oauth.accessToken).toHaveBeenLastCalledWith(expect.stringMatching(/^connection:/), 'organiser-rt');
    expect(youtube.fallback).toEqual({ enabled: true, maxConcurrent: 8, channelTitle: 'SportStage' });
  });

  it('marks a connection NEEDS_RECONNECT when Google refuses its token', async () => {
    const { youtube, oauth, store } = live();
    oauth.accessToken.mockRejectedValueOnce(new YouTubeApiError(400, 'invalid_grant', 'oauth.refresh'));
    await expect(youtube.createLive({ kind: 'ORGANISER', connectionId: connectionRow().id }, options)).rejects.toMatchObject({ reason: 'invalid_grant' });
    expect(store.updateConnection).toHaveBeenCalledWith(connectionRow().id, { status: 'NEEDS_RECONNECT' });
    await expect(live({ connection: connectionRow({ status: 'NEEDS_RECONNECT' }) }).youtube.getIngest({ kind: 'ORGANISER', connectionId: 'x' }, 's'))
      .rejects.toMatchObject({ reason: 'invalid_grant' });
    await expect(live({ fallbackRefreshToken: null }).youtube.getIngest({ kind: 'SPORTSTAGE' }, 's')).rejects.toMatchObject({ reason: 'fallbackUnavailable' });
    const unreadable = live();
    unreadable.cipher.decrypt.mockRejectedValueOnce(new Error('bad key'));
    await expect(unreadable.youtube.getIngest({ kind: 'ORGANISER', connectionId: 'x' }, 's')).rejects.toMatchObject({ name: 'YouTubeApiError', reason: 'tokenUnreadable' });
  });

  it('binds broadcast and stream, cleaning up when a later step fails', async () => {
    const { youtube, api } = live();
    expect(await youtube.createLive({ kind: 'SPORTSTAGE' }, options)).toEqual({ videoId: 'video-0001', streamId: 'stream-0001' });
    expect(api.bind).toHaveBeenCalledWith(expect.any(String), 'video-0001', 'stream-0001');
    api.bind.mockRejectedValueOnce(new YouTubeApiError(403, 'liveBroadcastBindingNotAllowed'));
    await expect(youtube.createLive({ kind: 'SPORTSTAGE' }, options)).rejects.toMatchObject({ reason: 'liveBroadcastBindingNotAllowed' });
    expect(api.deleteBroadcast).toHaveBeenCalledWith(expect.any(String), 'video-0001');
    expect(api.deleteStream).toHaveBeenCalledWith(expect.any(String), 'stream-0001');
  });

  it('ends broadcasts: complete, already complete, never live (deleted), gone', async () => {
    const { youtube, api } = live();
    expect(await youtube.endBroadcast({ kind: 'SPORTSTAGE' }, 'v')).toBe('completed');
    api.transition.mockRejectedValueOnce(new YouTubeApiError(403, 'redundantTransition'));
    expect(await youtube.endBroadcast({ kind: 'SPORTSTAGE' }, 'v')).toBe('already-complete');
    const refuse = () => api.transition.mockRejectedValueOnce(new YouTubeApiError(403, 'invalidTransition'));
    const lifecycle = (status: string | null) => api.listBroadcasts.mockResolvedValueOnce(status ? [{ id: 'v', lifeCycleStatus: status }] : []);
    for (const status of ['created', 'ready']) {
      refuse(); lifecycle(status);
      expect(await youtube.endBroadcast({ kind: 'SPORTSTAGE' }, 'v')).toBe('deleted');
    }
    const deletes = api.deleteBroadcast.mock.calls.length;
    refuse(); lifecycle('complete');
    expect(await youtube.endBroadcast({ kind: 'SPORTSTAGE' }, 'v')).toBe('already-complete');
    refuse(); lifecycle(null);
    expect(await youtube.endBroadcast({ kind: 'SPORTSTAGE' }, 'v')).toBe('missing');
    refuse(); lifecycle('live');
    expect(await youtube.endBroadcast({ kind: 'SPORTSTAGE' }, 'v')).toBe('completed');
    refuse(); lifecycle('liveStarting');
    await expect(youtube.endBroadcast({ kind: 'SPORTSTAGE' }, 'v')).rejects.toMatchObject({ reason: 'invalidTransition' });
    // A broadcast that has been live is never deleted.
    expect(api.deleteBroadcast.mock.calls.length).toBe(deletes);
    api.transition.mockRejectedValueOnce(new YouTubeApiError(404, 'liveBroadcastNotFound'));
    expect(await youtube.endBroadcast({ kind: 'SPORTSTAGE' }, 'v')).toBe('missing');
    api.transition.mockRejectedValueOnce(new YouTubeApiError(503, 'backendError'));
    await expect(youtube.endBroadcast({ kind: 'SPORTSTAGE' }, 'v')).rejects.toMatchObject({ reason: 'backendError' });
  });

  it('lists in batches of 50 ids', async () => {
    const { youtube, api } = live();
    const ids = Array.from({ length: 120 }, (_, i) => `video-${String(i).padStart(4, '0')}`);
    expect(Object.keys(await youtube.listBroadcasts({ kind: 'SPORTSTAGE' }, ids))).toHaveLength(120);
    expect(api.listBroadcasts.mock.calls.map(([, batch]) => batch.length)).toEqual([50, 50, 20]);
  });
});

describe('broadcast title', () => {
  it('uses team names and competition, never more than 100 characters, no angle brackets', () => {
    expect(youtubeTitle({ sides: ['Alpha XI', 'Beta CC'], competition: 'Winter Cup', sportName: 'Cricket' })).toBe('Alpha XI vs Beta CC · Winter Cup · SportStage');
    expect(youtubeTitle({ sides: null, competition: 'City Open', sportName: 'Badminton' })).toBe('Badminton match · City Open · SportStage');
    expect(youtubeTitle(null)).toBe('Live match · SportStage');
    const long = youtubeTitle({ sides: ['<A>'.repeat(30), 'B'.repeat(60)], competition: 'C'.repeat(80), sportName: 'Cricket' });
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long).not.toMatch(/[<>]/);
    expect(long.endsWith(' · SportStage')).toBe(true);
  });
});
