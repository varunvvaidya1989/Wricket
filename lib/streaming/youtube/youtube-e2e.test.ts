import type { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { RACQUET_ACCOUNTS, competitionByKey, racquetPersona, seedRacquetData } from '@/lib/streaming/scale/racquetFixture';
import { RestClient, SERVICE, createStage1Db, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';
import { FakeGoogle, type ChannelMode, type GoogleAccount } from '@/lib/streaming/youtube/fakeGoogle';
import { createStreamStore, createUserAuth } from '@/supabase/functions/_shared/streaming/store.mjs';
import { fakeCloudflare } from '@/supabase/functions/_shared/streaming/testing';
import { readYouTubeConfig } from '@/supabase/functions/_shared/youtube/config.mjs';
import { createTokenCipher, toBase64 } from '@/supabase/functions/_shared/youtube/crypto.mjs';
import { createGoogleOAuth, createYouTubeApi } from '@/supabase/functions/_shared/youtube/google.mjs';
import { createYouTubeLive } from '@/supabase/functions/_shared/youtube/live.mjs';
import { createYouTubeStore } from '@/supabase/functions/_shared/youtube/store.mjs';
import { createStreamAdminEndHandler } from '@/supabase/functions/stream-admin-end/handler.mjs';
import { createStreamCreateHandler } from '@/supabase/functions/stream-create/handler.mjs';
import { createStreamCredentialsHandler } from '@/supabase/functions/stream-credentials/handler.mjs';
import { createStreamEndHandler } from '@/supabase/functions/stream-end/handler.mjs';
import { createStreamSweepHandler } from '@/supabase/functions/stream-sweep/handler.mjs';
import { createYouTubeConnectHandler } from '@/supabase/functions/youtube-connect/handler.mjs';
import { createYouTubeOAuthCallbackHandler } from '@/supabase/functions/youtube-oauth-callback/handler.mjs';

/**
 * YouTube streaming end to end (streaming-tester). The real youtube-connect,
 * youtube-oauth-callback, stream-create, stream-credentials, stream-end,
 * stream-admin-end and stream-sweep handlers, wired exactly as
 * _shared/streaming/runtime.mjs wires them (real config, AES-GCM cipher,
 * Google OAuth client, YouTube API client, YouTubeLive, stream store and
 * YouTube store), over every migration on PGlite (real RPCs, grants,
 * constraints). Only Google's HTTP endpoints (FakeGoogle), Cloudflare and the
 * Supabase HTTP layer (RestClient, per-role) are stand-ins.
 *
 * Every console line, response body and redirect is captured and checked
 * after each test: no OAuth code, access or refresh token, client secret,
 * token key or stream key may appear (stream keys are allowed only in the
 * stream-credentials answer, by design).
 */

const id = (n: number) => `00000000-0000-4000-8000-${(0x7900 + n).toString(16).padStart(12, '0')}`;
const OWNER = id(1);
const ADMIN = id(2);
const OTHER = id(3);
const TOURNAMENT = id(4);
const TEAM_A = id(5);
const TEAM_B = id(6);
const MATCHES = Array.from({ length: 12 }, (_, i) => id(20 + i));
const PRIVATE_MATCH = id(40);

const CLIENT = { id: 'client-123.apps.googleusercontent.test', secret: 'GOCSPX-client-secret-value', redirectUri: 'https://db.test/functions/v1/youtube-oauth-callback' };
const TOKEN_KEY = toBase64(new Uint8Array(32).map((_, i) => (i * 37 + 11) % 256));
const FALLBACK_EMAIL = 'channel@sportstage.test';
const FALLBACK_TOKEN = '1//fallback-refresh-token-secret';
const SWEEP_SECRET = 'sweep-secret-'.padEnd(40, 'x');
const BASE_ENV: Record<string, string> = {
  YOUTUBE_CLIENT_ID: CLIENT.id, YOUTUBE_CLIENT_SECRET: CLIENT.secret, YOUTUBE_REDIRECT_URI: CLIENT.redirectUri,
  YOUTUBE_TOKEN_KEY: TOKEN_KEY, YOUTUBE_ENABLED: 'true', YOUTUBE_FALLBACK_ENABLED: 'true', YOUTUBE_FALLBACK_REFRESH_TOKEN: FALLBACK_TOKEN,
};

const PERSONAS: Record<string, Persona> = {
  'token-owner': { name: 'owner', account: OWNER, role: 'authenticated' },
  'token-admin': { name: 'admin', account: ADMIN, role: 'authenticated' },
  'token-other': { name: 'other', account: OTHER, role: 'authenticated' },
  'token-racquetOwner': racquetPersona('owner'),
};

let db: PGlite;
let google: FakeGoogle;
let offsetMs = 0;
const clock = () => new Date(Date.now() + offsetMs);
let consoleLines: string[] = [];
let answers: string[] = [];
let credentialAnswers: string[] = [];
let accountCounter = 0;

type Handler = (request: Request) => Promise<Response>;

function build(envOverrides: Record<string, string | undefined> = {}) {
  const env = { ...BASE_ENV, ...envOverrides };
  // As runtime.mjs: log = console.warn(event, JSON.stringify(fields)).
  const log = (event: string, fields: Record<string, unknown>) => console.warn(event, JSON.stringify(fields));
  const config = readYouTubeConfig((name: string) => env[name]);
  const service = new RestClient(db, SERVICE);
  const store = createStreamStore(service);
  const youtubeStore = createYouTubeStore(new RestClient(db, SERVICE));
  const oauth = config ? createGoogleOAuth({ clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri, fetcher: google.fetcher }) : null;
  const api = config ? createYouTubeApi({ fetcher: google.fetcher, log }) : null;
  const cipher = config ? createTokenCipher(config.tokenKey) : null;
  const youtube = config ? createYouTubeLive({ config, oauth, api, store: youtubeStore, cipher, log }) : null;
  const auth = createUserAuth({
    url: 'https://db.test', publicKey: 'publishable',
    createClient: (_url: string, _key: string, options: { global: { headers: { Authorization: string } } }) => {
      const persona = PERSONAS[options.global.headers.Authorization.replace(/^Bearer /, '')] ?? { name: 'anon', account: null, role: 'anon' as const };
      const rest = new RestClient(db, persona);
      return {
        auth: { getUser: async () => (persona.account ? { data: { user: { id: persona.account } }, error: null } : { data: { user: null }, error: { status: 401 } }) },
        rpc: rest.rpc.bind(rest),
        from: rest.from.bind(rest),
      };
    },
  });
  const cloudflare = fakeCloudflare();
  // The handler typings describe the real modules; JS inference of the real store/YouTubeLive is looser, hence the casts.
  const streamDeps = { store, auth, cloudflare, youtube, log, now: clock } as unknown as Parameters<typeof createStreamCreateHandler>[0];
  return {
    config, cipher, cloudflare,
    connect: createYouTubeConnectHandler({ auth, youtubeStore, youtubeConfig: config, oauth, api, cipher, streamStore: store, log, now: clock }) as Handler,
    callback: createYouTubeOAuthCallbackHandler({ youtubeStore, youtubeConfig: config, oauth, api, cipher, log, now: clock }) as Handler,
    create: createStreamCreateHandler(streamDeps) as Handler,
    credentials: createStreamCredentialsHandler(streamDeps) as Handler,
    end: createStreamEndHandler(streamDeps) as Handler,
    adminEnd: createStreamAdminEndHandler(streamDeps) as Handler,
    sweep: createStreamSweepHandler({ store, cloudflare, youtube, sweepSecret: SWEEP_SECRET, now: clock, log } as unknown as Parameters<typeof createStreamSweepHandler>[0]) as Handler,
  };
}

let fx: ReturnType<typeof build>;

type Answer = { status: number; text: string; location: string | null; body: Record<string, any> };

async function send(handler: Handler, request: Request, { credentials = false } = {}): Promise<Answer> {
  const response = await handler(request);
  const text = await response.text();
  const location = response.headers.get('Location');
  (credentials && response.ok ? credentialAnswers : answers).push(text, location ?? '');
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
  return { status: response.status, text, location, body };
}

const post = (token: string | null, body: unknown) => new Request('https://db.test/functions/v1/fn', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
});

function googleAccount(mode: ChannelMode, title = 'Club TV'): GoogleAccount {
  accountCounter += 1;
  return google.addAccount({ email: `organiser${accountCounter}@gmail.test`, channelId: `UCorganiser${String(accountCounter).padStart(6, '0')}`, channelTitle: title, mode });
}

const nonceOf = (location: string | null) => (location ? new URL(location.replace(/^sportstage:\/\//, 'https://app.test/')).searchParams.get('nonce') : null);

/**
 * youtube-connect start, Google consent, youtube-oauth-callback, then (as the
 * app does on the deep link) youtube-connect complete with the nonce, signed
 * in as `completeAs` (default: the same account).
 */
async function connectYouTube(account: GoogleAccount, { token = 'token-owner', returnTo, scopes, deny, complete = true, completeAs }: {
  token?: string; returnTo?: 'native' | 'web'; scopes?: string[]; deny?: boolean; complete?: boolean; completeAs?: string;
} = {}) {
  const start = await send(fx.connect, post(token, { action: 'start', ...(returnTo ? { returnTo } : {}) }));
  expect(start.status).toBe(200);
  const callbackUrl = await google.consent(start.body.url, account.email, { scopes, deny });
  const result = await send(fx.callback, new Request(callbackUrl));
  const nonce = nonceOf(result.location);
  const completion = complete && nonce ? await send(fx.connect, post(completeAs ?? token, { action: 'complete', nonce })) : null;
  return { start, callbackUrl, result, nonce, completion };
}

/** The 60-second refresh throttle, moved out of the way. */
const allowRefresh = () => db.exec(`update app_private.youtube_connections set checked_at = now() - interval '2 minutes'`);

const createYouTube = (matchId: string, extra: Record<string, unknown> = {}, token = 'token-owner') =>
  send(fx.create, post(token, { matchId, visibility: 'PUBLIC', provider: 'YOUTUBE', madeForKids: false, ...extra }));

const runSweep = () => send(fx.sweep, new Request('https://db.test/functions/v1/stream-sweep', { method: 'POST', headers: { authorization: `Bearer ${SWEEP_SECRET}` } }));

async function streamRow(streamId: string) {
  const { rows: [row] } = await db.query<Record<string, unknown>>('select * from public.match_streams where id = $1', [streamId]);
  return row;
}

async function connectionOf(account: string) {
  const { rows: [row] } = await db.query<Record<string, unknown>>('select * from app_private.youtube_connections where account_id = $1', [account]);
  return row;
}

const googleCount = () => google.requests.length;
const accountOfBroadcast = (videoId: string) => google.broadcasts.get(videoId)?.email;

describe('YouTube streaming end to end (real handlers, fake Google, PGlite)', () => {
  beforeAll(async () => {
    db = await createStage1Db();
    await seedRacquetData(db);
    await db.exec(`
      insert into auth.users(id) values ('${OWNER}'), ('${ADMIN}'), ('${OTHER}');
      insert into public.profiles(id, display_name) values ('${OWNER}', 'Owner Person'), ('${ADMIN}', 'Admin'), ('${OTHER}', 'Other');
      insert into app_private.platform_admins(user_id) values ('${ADMIN}');
      insert into public.tournaments(id, name, format, start_date, created_by, visibility, guest_viewing)
        values ('${TOURNAMENT}', 'Winter Cup', 'T20', '2026-12-01', '${OWNER}', 'PUBLIC', true);
      insert into public.teams(id, tournament_id, name, short_name, color_hex) values
        ('${TEAM_A}', '${TOURNAMENT}', 'Alpha XI', 'ALP', '#112233'), ('${TEAM_B}', '${TOURNAMENT}', 'Beta CC', 'BET', '#445566');
      insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by)
        select m, '${TOURNAMENT}', '${TEAM_A}', '${TEAM_B}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${OWNER}'
        from unnest(array[${MATCHES.map(m => `'${m}'::uuid`).join(', ')}]) m;
      insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by)
        values ('${PRIVATE_MATCH}', '${TOURNAMENT}', '${TEAM_A}', '${TEAM_B}', 'T20', 'PRIVATE', 'IN_PROGRESS', '${OWNER}');`);
  }, 300_000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    offsetMs = 0;
    consoleLines = [];
    answers = [];
    credentialAnswers = [];
    for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { consoleLines.push(args.map(String).join(' ')); });
    }
    google = new FakeGoogle(CLIENT);
    google.addAccount({ email: FALLBACK_EMAIL, channelId: 'UCsportstage000001', channelTitle: 'SportStage', mode: 'ready' });
    google.grantRefreshToken(FALLBACK_EMAIL, FALLBACK_TOKEN);
    fx = build();
    await db.exec(`delete from public.stream_reports; delete from public.match_streams; delete from app_private.stream_allowances;
      delete from app_private.youtube_connections; delete from app_private.youtube_oauth_states;
      delete from app_private.youtube_pending_connections; delete from app_private.youtube_blocked_channels;`);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // Never a secret in logs, responses or redirects.
    const secrets = [...google.issued, CLIENT.secret, FALLBACK_TOKEN, TOKEN_KEY];
    const logs = consoleLines.join('\n');
    const visible = answers.join('\n');
    for (const secret of secrets) {
      expect(logs.includes(secret), `console contains ${secret}`).toBe(false);
      expect(visible.includes(secret), `a response or redirect contains ${secret}`).toBe(false);
    }
    // Stream keys only in stream-credentials answers; tokens never there either.
    const credentials = credentialAnswers.join('\n');
    for (const secret of [...google.issued].filter(value => !value.startsWith('yt-key-'))) expect(credentials.includes(secret)).toBe(false);
    // Refresh tokens are never stored in plain text.
    const stored = JSON.stringify((await db.query('select * from app_private.youtube_connections')).rows)
      + JSON.stringify((await db.query('select * from app_private.youtube_oauth_states')).rows)
      + JSON.stringify((await db.query('select * from app_private.youtube_pending_connections')).rows)
      + JSON.stringify((await db.query('select * from public.match_streams')).rows);
    for (const secret of secrets) expect(stored.includes(secret), `database contains ${secret}`).toBe(false);
  });

  describe('OAuth connect', () => {
    it('round trip: PKCE consent, code exchange, channel, readiness probe deleted, encrypted token, deep link', async () => {
      const account = googleAccount('ready');
      const { start, callbackUrl, result, nonce, completion } = await connectYouTube(account, { complete: false });
      const consent = new URL(start.body.url).searchParams;
      expect(Object.fromEntries(['scope', 'access_type', 'prompt', 'include_granted_scopes', 'code_challenge_method', 'response_type'].map(k => [k, consent.get(k)]))).toEqual({
        // Requirements Y2 list "openid email" too; the implementation asks for force-ssl only (data minimisation).
        scope: 'https://www.googleapis.com/auth/youtube.force-ssl', access_type: 'offline', prompt: 'consent',
        include_granted_scopes: 'true', code_challenge_method: 'S256', response_type: 'code',
      });
      expect(consent.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // The state is stored hashed only.
      const states = (await db.query<{ state_hash: string }>('select state_hash from app_private.youtube_oauth_states')).rows;
      expect(states.map(s => s.state_hash)).not.toContain(consent.get('state'));
      expect(completion).toBeNull();
      expect(result.status).toBe(302);
      expect(result.location).toBe(`sportstage://youtube-connected?status=connected&nonce=${nonce}`);
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(new URL(callbackUrl).searchParams.get('code')).toBeTruthy();
      // Parked until the signed-in app confirms it (login-CSRF guard).
      expect(await connectionOf(OWNER)).toBeUndefined();
      const pendingRows = (await db.query<{ nonce_hash: string }>('select nonce_hash from app_private.youtube_pending_connections')).rows;
      expect(pendingRows).toHaveLength(1);
      expect(pendingRows[0].nonce_hash).not.toBe(nonce);
      const confirmed = await send(fx.connect, post('token-owner', { action: 'complete', nonce }));
      expect(confirmed.body).toMatchObject({ status: 'CONNECTED', liveReady: true, embedReady: true });
      expect((await db.query('select 1 from app_private.youtube_pending_connections')).rows).toHaveLength(0);
      // Probe: unlisted, embeddable, deleted straight away.
      expect(google.apiCalls()).toEqual(['GET /channels', 'POST /liveBroadcasts', 'DELETE /liveBroadcasts']);
      expect(google.broadcasts.size).toBe(0);
      const probe = JSON.parse(google.requests.find(r => r.url.includes('/liveBroadcasts?') && r.method === 'POST')?.body ?? '{}');
      expect(probe.status.privacyStatus).toBe('unlisted');
      // Stored encrypted and bound to the account.
      const row = await connectionOf(OWNER);
      expect(row).toMatchObject({ channel_id: account.channelId, channel_title: 'Club TV', live_ready: true, embed_ready: true, live_blocked: false, status: 'CONNECTED' });
      const [issued] = google.refreshTokensOf(account.email);
      const sealed = { ciphertext: String(row.refresh_token_ciphertext), iv: String(row.refresh_token_iv) };
      expect(await fx.cipher!.decrypt(sealed, OWNER)).toBe(issued.token);
      await expect(fx.cipher!.decrypt(sealed, OTHER)).rejects.toThrow();
      // The app reads it back through the function and the RPC, without tokens.
      const status = await send(fx.connect, post('token-owner', { action: 'status' }));
      expect(status.body).toEqual({
        status: 'CONNECTED', channelId: account.channelId, channelTitle: 'Club TV', liveReady: true, embedReady: true, liveBlocked: false,
        connectedAt: expect.any(String), serviceAvailable: true, fallbackAvailable: true,
      });
      const rpc = await new RestClient(db, PERSONAS['token-owner']).rpc('get_my_youtube_connection');
      expect(rpc.data).toMatchObject({ status: 'CONNECTED', channelId: account.channelId });
      expect((await new RestClient(db, PERSONAS['token-other']).rpc('get_my_youtube_connection')).data).toBeNull();
    });

    it.each<[ChannelMode, string, Record<string, boolean>]>([
      ['noEmbed', 'embed_not_ready', { live_ready: true, embed_ready: false, live_blocked: false }],
      ['notLive', 'not_live_enabled', { live_ready: false, embed_ready: false, live_blocked: false }],
      ['blocked', 'blocked', { live_ready: false, embed_ready: false, live_blocked: true }],
    ])('readiness %s → status=%s, stored flags', async (mode, status, flags) => {
      const { result } = await connectYouTube(googleAccount(mode), { returnTo: 'web' });
      expect(result.location).toMatch(new RegExp(`^https://sportstageapp\\.expo\\.app/account\\?youtube=${status}&nonce=[A-Za-z0-9_-]{43}$`));
      expect(await connectionOf(OWNER)).toMatchObject({ ...flags, status: 'CONNECTED' });
      expect(google.broadcasts.size).toBe(0);
    });

    it('a state works once: replaying the callback URL is refused without another code exchange', async () => {
      const { callbackUrl, result } = await connectYouTube(googleAccount('ready'));
      expect(result.status).toBe(302);
      const tokenCalls = google.requests.filter(r => r.url.endsWith('/token')).length;
      const replay = await send(fx.callback, new Request(callbackUrl));
      expect(replay.status).toBe(400);
      expect(replay.location).toBeNull();
      expect(replay.text).toMatch(/expired or was already used/);
      expect(google.requests.filter(r => r.url.endsWith('/token')).length).toBe(tokenCalls);
    });

    it('an expired state is refused and its code never exchanged', async () => {
      const account = googleAccount('ready');
      const start = await send(fx.connect, post('token-owner', { action: 'start' }));
      const callbackUrl = await google.consent(start.body.url, account.email);
      await db.exec(`update app_private.youtube_oauth_states set expires_at = now() - interval '1 second'`);
      const before = googleCount();
      const result = await send(fx.callback, new Request(callbackUrl));
      expect(result.status).toBe(400);
      expect(googleCount()).toBe(before);
      expect(await connectionOf(OWNER)).toBeUndefined();
    });

    it('unknown or malformed states get a plain page, never a redirect', async () => {
      for (const state of ['x'.repeat(43), 'short', '<script>'.repeat(6)]) {
        const result = await send(fx.callback, new Request(`${CLIENT.redirectUri}?state=${encodeURIComponent(state)}&code=4/abc`));
        expect(result.status).toBe(400);
        expect(result.location).toBeNull();
        expect(result.text).not.toContain('<script>');
      }
      expect(googleCount()).toBe(0);
    });

    it('a code replayed under a fresh state is refused by Google and changes nothing', async () => {
      const first = await connectYouTube(googleAccount('ready'));
      const before = await connectionOf(OWNER);
      const code = new URL(first.callbackUrl).searchParams.get('code') ?? '';
      const start = await send(fx.connect, post('token-owner', { action: 'start' }));
      const state = new URL(start.body.url).searchParams.get('state') ?? '';
      const result = await send(fx.callback, new Request(`${CLIENT.redirectUri}?state=${state}&code=${encodeURIComponent(code)}`));
      expect(result.location).toBe('sportstage://youtube-connected?status=error');
      expect(await connectionOf(OWNER)).toEqual(before);
    });

    it('cancelled consent, missing YouTube scope and no channel store nothing; granted tokens are revoked', async () => {
      expect((await connectYouTube(googleAccount('ready'), { deny: true })).result.location).toBe('sportstage://youtube-connected?status=cancelled');
      const unticked = googleAccount('ready');
      expect((await connectYouTube(unticked, { scopes: ['openid', 'email'] })).result.location).toBe('sportstage://youtube-connected?status=missing_scope');
      expect(google.refreshTokensOf(unticked.email).every(grant => grant.revoked)).toBe(true);
      const channelless = googleAccount('noChannel');
      expect((await connectYouTube(channelless)).result.location).toBe('sportstage://youtube-connected?status=no_channel');
      expect(google.refreshTokensOf(channelless.email).every(grant => grant.revoked)).toBe(true);
      expect(await connectionOf(OWNER)).toBeUndefined();
    });

    it('login CSRF: a connection finished by another signed-in account is refused and its grant revoked', async () => {
      const account = googleAccount('ready');
      // The attacker starts and consents with their own Google account, then gets the victim's app to open the link.
      const { completion } = await connectYouTube(account, { token: 'token-other', completeAs: 'token-owner' });
      expect(completion).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
      expect(await connectionOf(OWNER)).toBeUndefined();
      expect(await connectionOf(OTHER)).toBeUndefined();
      expect(google.refreshTokensOf(account.email).every(grant => grant.revoked)).toBe(true);
    });

    it('a completion nonce works once and expires', async () => {
      const { nonce, completion } = await connectYouTube(googleAccount('ready'));
      expect(completion?.status).toBe(200);
      expect((await send(fx.connect, post('token-owner', { action: 'complete', nonce }))).body.code).toBe('INVALID_REQUEST');
      const late = googleAccount('ready');
      const parked = await connectYouTube(late, { complete: false });
      await db.exec(`update app_private.youtube_pending_connections set expires_at = now() - interval '1 second'`);
      expect((await send(fx.connect, post('token-owner', { action: 'complete', nonce: parked.nonce }))).body.code).toBe('INVALID_REQUEST');
      expect(google.refreshTokensOf(late.email).every(grant => grant.revoked)).toBe(true);
      expect((await send(fx.connect, post('token-owner', { action: 'complete', nonce: 'x'.repeat(43) }))).body.code).toBe('INVALID_REQUEST');
    });

    it('reconnecting with a different Google account replaces the channel and its token', async () => {
      const first = googleAccount('ready', 'Old Channel');
      await connectYouTube(first);
      const second = googleAccount('noEmbed', 'New Channel');
      const { result } = await connectYouTube(second);
      expect(result.location).toMatch(/^sportstage:\/\/youtube-connected\?status=embed_not_ready&nonce=/);
      const row = await connectionOf(OWNER);
      expect(row).toMatchObject({ channel_id: second.channelId, channel_title: 'New Channel', embed_ready: false });
      expect(await fx.cipher!.decrypt({ ciphertext: String(row.refresh_token_ciphertext), iv: String(row.refresh_token_iv) }, OWNER))
        .toBe(google.refreshTokensOf(second.email)[0].token);
    });

    // DEFECT (low): youtube_save_connection overwrites the old token without
    // revoking it at Google, so the replaced account's grant stays live in the
    // user's Google account although SportStage can no longer use or revoke it.
    it('revokes the replaced Google grant when a different account is connected', async () => {
      const first = googleAccount('ready', 'Old Channel');
      await connectYouTube(first);
      await connectYouTube(googleAccount('ready', 'New Channel'));
      expect(google.refreshTokensOf(first.email).every(grant => grant.revoked)).toBe(true);
    });

    it('refresh re-runs readiness; a token revoked at Google means NEEDS_RECONNECT; disconnect revokes and deletes', async () => {
      const account = googleAccount('noEmbed');
      await connectYouTube(account);
      account.mode = 'ready';
      await allowRefresh();
      const refreshed = await send(fx.connect, post('token-owner', { action: 'refresh' }));
      expect(refreshed.body).toMatchObject({ status: 'CONNECTED', liveReady: true, embedReady: true });
      expect((await send(fx.connect, post('token-owner', { action: 'refresh' }))).body.code).toBe('RATE_LIMITED');
      account.mode = 'blocked';
      await allowRefresh();
      expect((await send(fx.connect, post('token-owner', { action: 'refresh' }))).body).toMatchObject({ liveBlocked: true, liveReady: false });
      // The user removes SportStage in their Google account.
      const [grant] = google.refreshTokensOf(account.email);
      google.fetcher('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token: grant.token }).toString() });
      // A fresh isolate (no cached access token) sees invalid_grant.
      fx = build();
      await allowRefresh();
      expect((await send(fx.connect, post('token-owner', { action: 'refresh' }))).body).toMatchObject({ status: 'NEEDS_RECONNECT' });
      const disconnected = await send(fx.connect, post('token-owner', { action: 'disconnect' }));
      expect(disconnected.body).toMatchObject({ status: 'NOT_CONNECTED' });
      expect(await connectionOf(OWNER)).toBeUndefined();
    });

    it('a pending (unconfirmed) connection is never shown or used for streaming', async () => {
      await connectYouTube(googleAccount('ready'), { complete: false });
      expect((await send(fx.connect, post('token-owner', { action: 'status' }))).body).toMatchObject({ status: 'NOT_CONNECTED' });
      expect((await new RestClient(db, PERSONAS['token-owner']).rpc('get_my_youtube_connection')).data).toBeNull();
      const created = await createYouTube(MATCHES[0]);
      expect(created.body.stream.youtube).toMatchObject({ channelKind: 'SPORTSTAGE' });
      expect(accountOfBroadcast(created.body.stream.youtube.videoId)).toBe(FALLBACK_EMAIL);
    });

    it('refresh is limited to 20 checks per UTC day', async () => {
      await connectYouTube(googleAccount('ready'));
      await db.exec(`update app_private.youtube_connections set checks_today = 20, checks_day = (now() at time zone 'UTC')::date,
        checked_at = now() - interval '2 minutes'`);
      const before = googleCount();
      expect((await send(fx.connect, post('token-owner', { action: 'refresh' }))).body.code).toBe('RATE_LIMITED');
      expect(googleCount()).toBe(before);
      // A new day resets the count.
      await db.exec(`update app_private.youtube_connections set checks_day = checks_day - 1`);
      expect((await send(fx.connect, post('token-owner', { action: 'refresh' }))).status).toBe(200);
    });

    it('disconnect revokes the grant at Google', async () => {
      const account = googleAccount('ready');
      await connectYouTube(account);
      await send(fx.connect, post('token-owner', { action: 'disconnect' }));
      expect(google.refreshTokensOf(account.email).every(grant => grant.revoked)).toBe(true);
      expect(await connectionOf(OWNER)).toBeUndefined();
    });
  });

  describe('stream-create channel choice', () => {
    it('ready organiser channel: public, embeddable, auto-start broadcast bound to a variable RTMP stream; client fields only', async () => {
      const account = googleAccount('ready');
      await connectYouTube(account);
      const before = google.requests.length;
      const result = await createYouTube(MATCHES[0], { madeForKids: true, latency: 'ultraLow' });
      expect(result.status).toBe(200);
      const stream = result.body.stream;
      expect(stream).toMatchObject({ provider: 'YOUTUBE', status: 'CREATED', visibility: 'PUBLIC',
        youtube: { channelKind: 'ORGANISER', channelTitle: 'Club TV', embeddable: true, latency: 'ultraLow' } });
      expect(stream.youtube.watchUrl).toBe(`https://www.youtube.com/watch?v=${stream.youtube.videoId}`);
      expect(result.text).not.toMatch(/stream\d{8}|youtube_stream_id|youtubeStreamId|connection|madeForKids/i);
      const broadcast = google.broadcasts.get(stream.youtube.videoId);
      expect(broadcast).toMatchObject({
        email: account.email, privacyStatus: 'public', madeForKids: true, latency: 'ultraLow', enableEmbed: true, enableAutoStart: true,
        enableAutoStop: false, enableDvr: true, recordFromStart: true, title: 'Alpha XI vs Beta CC · Winter Cup · SportStage',
      });
      expect(broadcast?.boundStreamId).toMatch(/^stream/);
      expect(broadcast?.title).not.toMatch(/Owner Person/);
      expect(google.requests.slice(before).map(r => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
        'POST /token', 'POST /youtube/v3/liveBroadcasts', 'POST /youtube/v3/liveStreams', 'POST /youtube/v3/liveBroadcasts/bind']);
      const row = await streamRow(stream.id);
      expect(row).toMatchObject({ youtube_channel_kind: 'ORGANISER', youtube_made_for_kids: true, provider_input_id: null, burned_in_score: false });
      expect(row.youtube_connection_id).toBeTruthy();
      expect(fx.cloudflare.createLiveInput).not.toHaveBeenCalled();
    });

    it.each<[string, ChannelMode | null]>([
      ['not connected', null], ['embed not ready', 'noEmbed'], ['not live enabled', 'notLive'],
    ])('%s → SportStage channel', async (_label, mode) => {
      if (mode) await connectYouTube(googleAccount(mode));
      const result = await createYouTube(MATCHES[1]);
      expect(result.status).toBe(200);
      expect(result.body.stream.youtube).toMatchObject({ channelKind: 'SPORTSTAGE', channelTitle: 'SportStage' });
      expect(accountOfBroadcast(result.body.stream.youtube.videoId)).toBe(FALLBACK_EMAIL);
    });

    it('a blocked organiser channel never falls back', async () => {
      await connectYouTube(googleAccount('blocked'));
      const before = googleCount();
      const result = await createYouTube(MATCHES[2]);
      expect(result).toMatchObject({ status: expect.any(Number), body: { code: 'YOUTUBE_UNAVAILABLE' } });
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(googleCount()).toBe(before);
      expect((await db.query('select 1 from public.match_streams where match_id = $1', [MATCHES[2]])).rows).toHaveLength(0);
    });

    it('a blocked organiser cannot reach the SportStage channel by disconnecting', async () => {
      await connectYouTube(googleAccount('blocked'));
      await send(fx.connect, post('token-owner', { action: 'disconnect' }));
      expect(await connectionOf(OWNER)).toBeUndefined();
      const result = await createYouTube(MATCHES[2]);
      expect(result.body.code).toBe('YOUTUBE_UNAVAILABLE');
      expect(google.broadcasts.size).toBe(0);
    });

    it('a block discovered at create marks the connection blocked, fails the row and never touches the SportStage channel', async () => {
      await connectYouTube(googleAccount('blockedAtCreate'));
      expect(await connectionOf(OWNER)).toMatchObject({ live_ready: true, embed_ready: true, live_blocked: false });
      const result = await createYouTube(MATCHES[3]);
      expect(result.body.code).toBe('YOUTUBE_UNAVAILABLE');
      expect(google.requests.some(r => r.body.includes(FALLBACK_TOKEN))).toBe(false);
      expect([...google.broadcasts.values()].filter(b => b.email === FALLBACK_EMAIL)).toHaveLength(0);
      expect(await connectionOf(OWNER)).toMatchObject({ live_blocked: true, live_ready: false });
      const { rows } = await db.query<{ status: string }>('select status from public.match_streams where match_id = $1', [MATCHES[3]]);
      expect(rows).toEqual([{ status: 'FAILED' }]);
      // Retrying is refused before any Google call.
      const before = googleCount();
      expect((await createYouTube(MATCHES[3])).body.code).toBe('YOUTUBE_UNAVAILABLE');
      expect(googleCount()).toBe(before);
    });

    it('embedding refused at create moves the match once to the SportStage channel and records embed_ready false', async () => {
      await connectYouTube(googleAccount('noEmbedAtCreate'));
      const result = await createYouTube(MATCHES[4]);
      expect(result.status).toBe(200);
      expect(result.body.stream.youtube).toMatchObject({ channelKind: 'SPORTSTAGE' });
      expect(accountOfBroadcast(result.body.stream.youtube.videoId)).toBe(FALLBACK_EMAIL);
      expect(await connectionOf(OWNER)).toMatchObject({ embed_ready: false, live_ready: true });
      expect((await streamRow(result.body.stream.id)).youtube_connection_id).toBeNull();
    });

    it('fallback switched off: an organiser that is not ready is refused', async () => {
      fx = build({ YOUTUBE_FALLBACK_ENABLED: 'false' });
      await connectYouTube(googleAccount('noEmbed'));
      const result = await createYouTube(MATCHES[5]);
      expect(result.body.code).toBe('YOUTUBE_UNAVAILABLE');
      expect(google.broadcasts.size).toBe(0);
      // A ready organiser channel still works without the fallback.
      await connectYouTube(googleAccount('ready'));
      expect((await createYouTube(MATCHES[5])).body.stream.youtube).toMatchObject({ channelKind: 'ORGANISER' });
    });

    it('caps the SportStage channel at 8 active streams', async () => {
      const occupy = async (count: number) => {
        for (const matchId of MATCHES.slice(4, 4 + count)) {
          await runAs(db, SERVICE, `insert into public.match_streams(match_id, visibility, provider, status, created_by, youtube_channel_kind,
            youtube_latency, youtube_made_for_kids, youtube_video_id) values ($1, 'PUBLIC', 'YOUTUBE', 'LIVE', $2, 'SPORTSTAGE', 'low', false, $3)`,
          [matchId, OTHER, `occupied${matchId.slice(-6)}`]);
        }
      };
      await occupy(7);
      const seventh = await createYouTube(MATCHES[0]);
      expect(seventh.body.stream.youtube).toMatchObject({ channelKind: 'SPORTSTAGE' });
      // Now 8 active: the ninth is refused, and status reports the fallback unavailable.
      const ninth = await createYouTube(MATCHES[1]);
      expect(ninth.body.code).toBe('YOUTUBE_UNAVAILABLE');
      expect(ninth.body.message ?? ninth.body.error).toBeTruthy();
      expect((await send(fx.connect, post('token-owner', { action: 'status' }))).body).toMatchObject({ fallbackAvailable: false });
      // Ended streams free a slot.
      await db.exec(`update public.match_streams set status = 'ENDED', ended_at = now() where match_id = '${MATCHES[4]}'`);
      expect((await createYouTube(MATCHES[1])).status).toBe(200);
    });

    it('fallback cap holds under concurrent creates (YTCAP trigger) and for direct writes', async () => {
      for (const matchId of MATCHES.slice(5, 12)) {
        await runAs(db, SERVICE, `insert into public.match_streams(match_id, visibility, provider, status, created_by, youtube_channel_kind,
          youtube_latency, youtube_made_for_kids, youtube_video_id) values ($1, 'PUBLIC', 'YOUTUBE', 'LIVE', $2, 'SPORTSTAGE', 'low', false, $3)`,
        [matchId, OTHER, `occupied${matchId.slice(-6)}`]);
      }
      // Seven active: four creates race for the last slot.
      const results = await Promise.all(MATCHES.slice(0, 4).map(matchId => createYouTube(matchId)));
      expect(results.filter(r => r.status === 200)).toHaveLength(1);
      for (const refused of results.filter(r => r.status !== 200)) expect(refused.body.code).toBe('YOUTUBE_UNAVAILABLE');
      const { rows: [{ active }] } = await db.query<{ active: number }>(`select count(*)::int as active from public.match_streams
        where provider = 'YOUTUBE' and youtube_channel_kind = 'SPORTSTAGE' and status in ('CREATED', 'LIVE', 'RECONNECTING')`);
      expect(active).toBe(8);
      // No orphaned broadcasts on the SportStage channel for the refused creates.
      expect([...google.broadcasts.values()].filter(b => b.email === FALLBACK_EMAIL)).toHaveLength(1);
      // The database refuses a ninth directly, and reviving an ended one.
      await expect(runAs(db, SERVICE, `insert into public.match_streams(match_id, visibility, provider, status, created_by, youtube_channel_kind,
        youtube_latency, youtube_made_for_kids) values ($1, 'PUBLIC', 'YOUTUBE', 'CREATED', $2, 'SPORTSTAGE', 'low', false)`, [MATCHES[4], OTHER]))
        .rejects.toMatchObject({ code: 'YTCAP' });
      await db.exec(`update public.match_streams set status = 'ENDED', ended_at = now() where match_id = '${MATCHES[5]}'`);
      await runAs(db, SERVICE, `insert into public.match_streams(match_id, visibility, provider, status, created_by, youtube_channel_kind,
        youtube_latency, youtube_made_for_kids) values ($1, 'PUBLIC', 'YOUTUBE', 'CREATED', $2, 'SPORTSTAGE', 'low', false)`, [MATCHES[4], OTHER]);
      await expect(db.query(`update public.match_streams set status = 'LIVE', ended_at = null where match_id = $1 and status = 'ENDED'`, [MATCHES[5]]))
        .rejects.toMatchObject({ code: 'YTCAP' });
    });

    it('YOUTUBE_ENABLED off: YOUTUBE_UNAVAILABLE without touching Google or the database; Cloudflare unchanged', async () => {
      fx = build({ YOUTUBE_ENABLED: 'false' });
      const result = await createYouTube(MATCHES[6]);
      expect(result.body.code).toBe('YOUTUBE_UNAVAILABLE');
      expect(googleCount()).toBe(0);
      expect((await db.query('select 1 from public.match_streams')).rows).toHaveLength(0);
      const cloudflare = await send(fx.create, post('token-owner', { matchId: MATCHES[6], visibility: 'PUBLIC' }));
      expect(cloudflare.status).toBe(200);
      expect(cloudflare.body.stream).not.toHaveProperty('provider');
      expect(cloudflare.body.stream).not.toHaveProperty('youtube');
      expect(googleCount()).toBe(0);
    });

    it('YouTube secrets missing: the same refusal, and Cloudflare streams work', async () => {
      fx = build({ YOUTUBE_TOKEN_KEY: undefined });
      expect(fx.config).toBeNull();
      expect((await createYouTube(MATCHES[6])).body.code).toBe('YOUTUBE_UNAVAILABLE');
      expect((await send(fx.create, post('token-owner', { matchId: MATCHES[6], visibility: 'TOURNAMENT' }))).status).toBe(200);
    });

    it('validates audience and made-for-kids before anything else', async () => {
      expect((await send(fx.create, post('token-owner', { matchId: PRIVATE_MATCH, visibility: 'TOURNAMENT', provider: 'YOUTUBE', madeForKids: false }))).body.code).toBe('INVALID_REQUEST');
      expect((await send(fx.create, post('token-owner', { matchId: MATCHES[7], visibility: 'PUBLIC', provider: 'YOUTUBE' }))).body.code).toBe('INVALID_REQUEST');
      expect((await createYouTube(MATCHES[7], { madeForKids: 'no' })).body.code).toBe('INVALID_REQUEST');
      expect((await createYouTube(MATCHES[7], {}, 'token-other')).body.code).toBe('FORBIDDEN');
      expect(googleCount()).toBe(0);
    });

    it('badminton: titled by sport and competition only, billed and checked like Cloudflare', async () => {
      const comp = competitionByKey('PUBLIC/LIVE');
      const result = await send(fx.create, post('token-racquetOwner', { matchId: comp.ssm, sport: 'BADMINTON', visibility: 'PUBLIC', provider: 'YOUTUBE', madeForKids: false }));
      expect(result.status).toBe(200);
      const broadcast = google.broadcasts.get(result.body.stream.youtube.videoId);
      expect(broadcast?.title).toMatch(/^Badminton match · .+ · SportStage$/);
      expect(broadcast?.title).not.toMatch(/Racquet /);
      expect((await streamRow(result.body.stream.id)).billing_owner_id).toBe(RACQUET_ACCOUNTS.owner);
    });

    it('burnedInScore is stored and returned for YouTube and Cloudflare', async () => {
      const yt = await createYouTube(MATCHES[8], { burnedInScore: true });
      expect(yt.body.stream.burnedInScore).toBe(true);
      const cf = await send(fx.create, post('token-owner', { matchId: MATCHES[9], visibility: 'TOURNAMENT', burnedInScore: true }));
      expect(cf.body.stream.burnedInScore).toBe(true);
      expect((await streamRow(cf.body.stream.id)).burned_in_score).toBe(true);
    });
  });

  describe('credentials, end, admin end and sweep', () => {
    it('full life: credentials → goes live → sweep LIVE → end completes with replay; keys only in the credentials answer', async () => {
      await connectYouTube(googleAccount('ready'));
      const created = await createYouTube(MATCHES[0]);
      const { id: streamId, youtube } = created.body.stream;
      const credentials = await send(fx.credentials, post('token-owner', { streamId }), { credentials: true });
      expect(credentials.status).toBe(200);
      const key = [...google.streams.values()][0].key;
      expect(credentials.body).toEqual({ rtmpsUrl: 'rtmps://a.rtmps.youtube.com/live2', streamKey: key, expiresAt: expect.any(String) });
      expect((await send(fx.credentials, post('token-other', { streamId }))).body.code).toBe('FORBIDDEN');

      google.goLive(youtube.videoId, '2026-12-16T10:00:05.000Z');
      const swept = await runSweep();
      expect(swept.status).toBe(200);
      expect(await streamRow(streamId)).toMatchObject({ status: 'LIVE' });
      expect(new Date(String((await streamRow(streamId)).started_at)).toISOString()).toBe('2026-12-16T10:00:05.000Z');

      const ended = await send(fx.end, post('token-owner', { streamId }));
      expect(ended.body.stream).toMatchObject({ status: 'ENDED', endReason: 'USER', replayUrl: youtube.watchUrl });
      expect(google.broadcasts.get(youtube.videoId)?.lifeCycleStatus).toBe('complete');
      // Ending again is harmless and does not call YouTube.
      const before = googleCount();
      expect((await send(fx.end, post('token-owner', { streamId }))).body.stream.status).toBe('ENDED');
      expect(googleCount()).toBe(before);
    });

    it('ending a broadcast that never went live deletes it and sets no replay', async () => {
      const created = await createYouTube(MATCHES[1]);
      const ended = await send(fx.end, post('token-owner', { streamId: created.body.stream.id }));
      expect(ended.body.stream.status).toBe('ENDED');
      expect(ended.body.stream.replayUrl ?? null).toBeNull();
      expect(google.broadcasts.has(created.body.stream.youtube.videoId)).toBe(false);
    });

    it('admin end completes a live broadcast with reason ADMIN; non-admins are refused', async () => {
      const created = await createYouTube(MATCHES[2]);
      google.goLive(created.body.stream.youtube.videoId, new Date().toISOString());
      const body = { streamId: created.body.stream.id, reason: 'Reported content' };
      expect((await send(fx.adminEnd, post('token-owner', body))).body.code).toBe('FORBIDDEN');
      const ended = await send(fx.adminEnd, post('token-admin', body));
      expect(ended.body.stream).toMatchObject({ status: 'ENDED', endReason: 'ADMIN' });
      expect(google.broadcasts.get(created.body.stream.youtube.videoId)?.lifeCycleStatus).toBe('complete');
    });

    it('sweep: completed at YouTube → ENDED with replay; deleted at YouTube → ENDED PROVIDER', async () => {
      const a = await createYouTube(MATCHES[3]);
      const b = await createYouTube(MATCHES[4]);
      google.goLive(a.body.stream.youtube.videoId, '2026-12-16T09:00:00.000Z');
      google.finish(a.body.stream.youtube.videoId, '2026-12-16T09:30:00.000Z');
      google.broadcasts.delete(b.body.stream.youtube.videoId);
      expect((await runSweep()).status).toBe(200);
      expect(await streamRow(a.body.stream.id)).toMatchObject({ status: 'ENDED', end_reason: 'USER', replay_url: a.body.stream.youtube.watchUrl });
      expect(await streamRow(b.body.stream.id)).toMatchObject({ status: 'ENDED', end_reason: 'PROVIDER' });
      // One liveBroadcasts.list for the SportStage channel, not one per stream.
      expect(google.apiCalls().filter(call => call === 'GET /liveBroadcasts')).toHaveLength(1);
    });

    it('sweep: a YouTube stream not live 15 minutes after creation is expired and its broadcast deleted', async () => {
      const created = await createYouTube(MATCHES[5]);
      offsetMs = 16 * 60_000;
      expect((await runSweep()).status).toBe(200);
      expect(await streamRow(created.body.stream.id)).toMatchObject({ status: 'ENDED', end_reason: 'EXPIRED', replay_url: null });
      expect(google.broadcasts.has(created.body.stream.youtube.videoId)).toBe(false);
    });

    it('YouTube switched off after going live: existing streams can still be ended', async () => {
      const created = await createYouTube(MATCHES[6]);
      google.goLive(created.body.stream.youtube.videoId, new Date().toISOString());
      fx = build({ YOUTUBE_ENABLED: 'false' });
      const ended = await send(fx.end, post('token-owner', { streamId: created.body.stream.id }));
      expect(ended.body.stream).toMatchObject({ status: 'ENDED', replayUrl: created.body.stream.youtube.watchUrl });
      expect(google.broadcasts.get(created.body.stream.youtube.videoId)?.lifeCycleStatus).toBe('complete');
    });

    it('organiser disconnects mid-stream: the user can still end it locally', async () => {
      await connectYouTube(googleAccount('ready'));
      const created = await createYouTube(MATCHES[7]);
      google.goLive(created.body.stream.youtube.videoId, new Date().toISOString());
      await runSweep();
      await send(fx.connect, post('token-owner', { action: 'disconnect' }));
      expect((await streamRow(created.body.stream.id)).youtube_connection_id).toBeNull();
      const ended = await send(fx.end, post('token-owner', { streamId: created.body.stream.id }));
      expect(ended.body.stream.status).toBe('ENDED');
    });

    // DEFECT (medium): after the organiser disconnects (or revokes SportStage in
    // Google) during a live YouTube stream, the sweep cannot read the broadcast
    // (connectionMissing / invalid_grant) and skips the row every minute, so it
    // stays LIVE (live badge, allowance minutes) until the 360-minute cap, even
    // after the phone stopped and YouTube completed the broadcast.
    // stream-sweep/handler.mjs reconcileYouTube: the catch only counts `failed`.
    it('sweep ends a live organiser-channel row whose connection is gone', async () => {
      await connectYouTube(googleAccount('ready'));
      const created = await createYouTube(MATCHES[8]);
      google.goLive(created.body.stream.youtube.videoId, new Date().toISOString());
      await runSweep();
      await send(fx.connect, post('token-owner', { action: 'disconnect' }));
      google.finish(created.body.stream.youtube.videoId, new Date().toISOString());
      offsetMs = 5 * 60_000;
      await runSweep();
      expect((await streamRow(created.body.stream.id)).status).toBe('ENDED');
    });
  });

  describe('YouTube switched off (server flag)', () => {
    it('connect start and the callback refuse; status and disconnect still work; nothing reaches Google except revoke', async () => {
      const account = googleAccount('ready');
      await connectYouTube(account);
      fx = build({ YOUTUBE_ENABLED: 'false' });
      expect((await send(fx.connect, post('token-owner', { action: 'start' }))).body.code).toBe('YOUTUBE_UNAVAILABLE');
      expect((await send(fx.connect, post('token-owner', { action: 'status' }))).body).toMatchObject({ status: 'CONNECTED', serviceAvailable: false, fallbackAvailable: false });
      expect((await send(fx.callback, new Request(`${CLIENT.redirectUri}?state=${'s'.repeat(43)}&code=4/x`))).status).toBe(503);
      const before = googleCount();
      await send(fx.connect, post('token-owner', { action: 'disconnect' }));
      expect(google.requests.slice(before).map(r => new URL(r.url).pathname)).toEqual(['/revoke']);
      expect(google.refreshTokensOf(account.email).every(grant => grant.revoked)).toBe(true);
    });
  });
});
