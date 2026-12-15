import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { StreamApiError, streamApi } from '@/lib/streaming/streamApi';
import { loadLiveVideoMatchIds } from '@/lib/streaming/useMatchStream';
import { loadGuestRacquetScore } from '@/lib/streaming/useRacquetScoreSnapshot';
import {
  RACQUET_ACCOUNTS, RACQUET_MATCHES, competitionByKey, racquetPersona, seedRacquetData, type RacquetRole,
} from '@/lib/streaming/scale/racquetFixture';
import { RestClient, SERVICE, createStage1Db, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';
import { createStreamStore, createUserAuth } from '@/supabase/functions/_shared/streaming/store.mjs';
import type { CloudflareStream, PlaybackSigner, StreamIds } from '@/supabase/functions/_shared/streaming/types.d.mts';
import { createStreamCreateHandler } from '@/supabase/functions/stream-create/handler.mjs';
import { createStreamCredentialsHandler } from '@/supabase/functions/stream-credentials/handler.mjs';
import { createStreamEndHandler } from '@/supabase/functions/stream-end/handler.mjs';
import { createStreamPlaybackHandler } from '@/supabase/functions/stream-playback/handler.mjs';
import { createStreamSweepHandler } from '@/supabase/functions/stream-sweep/handler.mjs';

/**
 * Badminton live video end to end (streaming-tester): the real stream-create,
 * stream-credentials, stream-end and stream-playback handlers with the real
 * store and user-auth modules, over every migration on PGlite (real RLS,
 * RPCs and triggers). Only Cloudflare and the Supabase HTTP layer are
 * stand-ins: RestClient runs each request under the caller's role and JWT.
 * Then the app's own read code (streamApi, the badge query, the guest score)
 * against the same rows as a guest and as signed-in users.
 */

// Hoisted above the imports by Vitest: the app's supabase client is the test harness.
const harness = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('@/lib/supabase/client', () => ({ getSupabaseClient: () => harness.client }));

let db: PGlite;
const tokenOf = (role: RacquetRole) => `token-${role}`;
const roleOfToken = (token: string): RacquetRole | undefined => (token.startsWith('token-') ? token.slice(6) as RacquetRole : undefined);

// Cricket match for the "no sport" regression.
const CRICKET = {
  owner: '00000000-0000-4000-8000-00000000c001', scorer: '00000000-0000-4000-8000-00000000c002',
  tournament: '00000000-0000-4000-8000-00000000c010', match: '00000000-0000-4000-8000-00000000c020',
  teamA: '00000000-0000-4000-8000-00000000c030', teamB: '00000000-0000-4000-8000-00000000c031',
};

function personaForToken(token: string): Persona | undefined {
  if (token === 'token-cricketScorer') return { name: 'cricketScorer', account: CRICKET.scorer, role: 'authenticated' };
  const role = roleOfToken(token);
  return role && role !== 'guest' && role in RACQUET_ACCOUNTS ? racquetPersona(role) : undefined;
}

/** Cloudflare stand-in: unique input ids, records what each call was told (never the key). */
function fakeCloudflare() {
  let counter = 0;
  const created: StreamIds[] = [];
  const disabled: string[] = [];
  const cloudflare: CloudflareStream = {
    playbackUrl: uid => `https://customer-test.cloudflarestream.com/${uid}/manifest/video.m3u8`,
    createLiveInput: async ids => { counter += 1; created.push(ids); return { uid: `input${counter.toString().padStart(24, '0')}` }; },
    getIngest: async () => ({ rtmpsUrl: 'rtmps://live.cloudflare.com:443/live/', streamKey: 'never-logged-key' }),
    disableLiveInput: async uid => { disabled.push(uid); },
    deleteLiveInput: async () => undefined,
  };
  return { cloudflare, created, disabled };
}

function buildDeps() {
  const cf = fakeCloudflare();
  const log = vi.fn();
  const signer: PlaybackSigner = { sign: async sub => `signed.${sub}` };
  const auth = createUserAuth({
    url: 'https://db.test', publicKey: 'publishable',
    createClient: (_url: string, _key: string, options: { global: { headers: { Authorization: string } } }) => {
      const token = options.global.headers.Authorization.replace(/^Bearer /, '');
      const persona = personaForToken(token) ?? { name: 'anon', account: null, role: 'anon' as const };
      const rest = new RestClient(db, persona);
      return {
        auth: { getUser: async () => (persona.account ? { data: { user: { id: persona.account } }, error: null } : { data: { user: null }, error: { status: 401 } }) },
        rpc: rest.rpc.bind(rest),
        from: rest.from.bind(rest),
      };
    },
  });
  const deps = { store: createStreamStore(new RestClient(db, SERVICE)), auth, cloudflare: cf.cloudflare, log, now: () => new Date(), signer };
  return {
    ...cf, log,
    create: createStreamCreateHandler(deps),
    credentials: createStreamCredentialsHandler(deps),
    end: createStreamEndHandler(deps),
    playback: createStreamPlaybackHandler(deps),
  };
}

type Handler = (request: Request) => Promise<Response>;
async function call(handler: Handler, role: RacquetRole | 'cricketScorer', body: unknown) {
  const response = await handler(new Request('https://example.test/functions/v1/stream', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer token-${role}` }, body: JSON.stringify(body),
  }));
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, any> };
}

let fx: ReturnType<typeof buildDeps>;
const LIVE_COMP = () => competitionByKey('PUBLIC/LIVE');

/** Points the app's supabase client at the database as this persona; functions go to the real handlers. */
function signInApp(role: RacquetRole) {
  const persona = racquetPersona(role);
  const rest = new RestClient(db, persona);
  harness.client = {
    from: rest.from.bind(rest),
    channel: () => ({ on() { return this; }, subscribe() { return this; } }),
    removeChannel: async () => undefined,
    functions: {
      invoke: async (name: string, { body }: { body: Record<string, unknown> }) => {
        const handler = { 'stream-create': fx.create, 'stream-credentials': fx.credentials, 'stream-end': fx.end, 'stream-playback': fx.playback }[name];
        if (!handler) throw new Error(`No handler for ${name}`);
        const response = await handler(new Request(`https://example.test/functions/v1/${name}`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...(persona.account ? { authorization: `Bearer ${tokenOf(role)}` } : {}) }, body: JSON.stringify(body),
        }));
        // supabase-js: non-2xx is a FunctionsHttpError carrying the Response.
        return response.ok ? { data: await response.json(), error: null } : { data: null, error: { context: response } };
      },
    },
  };
  return rest;
}

describe('badminton live video end to end (real handlers, store and RLS on PGlite)', () => {
  beforeAll(async () => {
    db = await createStage1Db();
    await seedRacquetData(db);
    await db.exec(`
      insert into auth.users(id) values ('${CRICKET.owner}'), ('${CRICKET.scorer}');
      insert into public.profiles(id, display_name) values ('${CRICKET.owner}', 'Cricket Owner'), ('${CRICKET.scorer}', 'Cricket Scorer');
      insert into public.tournaments(id, name, format, start_date, created_by, visibility, guest_viewing)
        values ('${CRICKET.tournament}', 'Cup', 'T20', '2026-12-01', '${CRICKET.owner}', 'PUBLIC', true);
      insert into public.tournament_members(tournament_id, account_id, role, status) values ('${CRICKET.tournament}', '${CRICKET.scorer}', 'SCORER', 'ACTIVE');
      insert into public.teams(id, tournament_id, name, short_name, color_hex) values
        ('${CRICKET.teamA}', '${CRICKET.tournament}', 'Alpha', 'ALP', '#112233'), ('${CRICKET.teamB}', '${CRICKET.tournament}', 'Beta', 'BET', '#445566');
      insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by)
        values ('${CRICKET.match}', '${CRICKET.tournament}', '${CRICKET.teamA}', '${CRICKET.teamB}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${CRICKET.owner}');
      set session_replication_role = replica;
      insert into public.sport_public_live_snapshots(scoring_match_id, sport_id, sport_code, competition_id, competition_name, fixture_id,
          participant_a, participant_b, match_format, status, headline_score, share_slug)
        select m.id, m.sport_id, 'BADMINTON', m.competition_id, 'Cup', m.fixture_id, 'Match Player', 'Opponent', 'SINGLES', 'LIVE', '1-0 · 11-9', 'cup-live-1'
        from public.sport_scoring_matches m where m.id = '${LIVE_COMP().ssm}';
      set session_replication_role = origin;`);
  }, 300_000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    fx = buildDeps();
    await db.exec('delete from public.stream_reports; delete from public.match_streams; delete from app_private.stream_allowances;');
  });

  describe('stream-create', () => {
    it('creates a badminton stream for an organiser: linked to the sport match, billed to the competition owner', async () => {
      const result = await call(fx.create, 'organiser', { matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' });
      expect(result.status).toBe(200);
      expect(result.body.stream).toMatchObject({ matchId: LIVE_COMP().ssm, sport: 'BADMINTON', status: 'CREATED', visibility: 'PUBLIC' });
      expect(result.body.usage).toMatchObject({ allowanceMinutes: expect.any(Number), remainingMinutes: expect.any(Number) });
      expect(result.text).not.toMatch(/never-logged-key|provider_input_id|billing_owner_id|created_by/);
      const [row] = (await db.query<Record<string, unknown>>('select match_id, sport_scoring_match_id, sport, billing_owner_id, created_by, provider_input_id from public.match_streams')).rows;
      expect(row).toMatchObject({ match_id: null, sport_scoring_match_id: LIVE_COMP().ssm, sport: 'BADMINTON', billing_owner_id: RACQUET_ACCOUNTS.owner, created_by: RACQUET_ACCOUNTS.organiser });
      // The provider input names the sport match; PUBLIC needs no signed URLs.
      expect(fx.created).toEqual([{ streamId: result.body.stream.id, matchId: LIVE_COMP().ssm, requireSignedURLs: false, sport: 'BADMINTON' }]);
    });

    it('lets the fixture official and the friendly creator stream, to the audiences they may use', async () => {
      expect((await call(fx.create, 'official', { matchId: LIVE_COMP().ssm, visibility: 'TOURNAMENT', sport: 'BADMINTON' })).status).toBe(200);
      const friendly = await call(fx.create, 'friendlyCreator', { matchId: RACQUET_MATCHES.friendly, visibility: 'TOURNAMENT', sport: 'BADMINTON' });
      expect(friendly.status).toBe(200);
      expect(fx.created.at(-1)).toMatchObject({ requireSignedURLs: true, sport: 'BADMINTON' });
      // A scheduled (not yet started) friendly may go live too.
      expect((await call(fx.create, 'friendlyCreator', { matchId: RACQUET_MATCHES.scheduledFriendly, visibility: 'TOURNAMENT', sport: 'BADMINTON' })).status).toBe(200);
      const owners = (await db.query<{ billing_owner_id: string }>('select billing_owner_id from public.match_streams where sport_scoring_match_id = $1', [RACQUET_MATCHES.friendly])).rows;
      expect(owners).toEqual([{ billing_owner_id: RACQUET_ACCOUNTS.friendlyCreator }]);
    });

    it('is idempotent per sport match: a second create returns the same stream and no new input', async () => {
      const first = await call(fx.create, 'owner', { matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' });
      const second = await call(fx.create, 'organiser', { matchId: LIVE_COMP().ssm, visibility: 'TOURNAMENT', sport: 'BADMINTON' });
      expect(second.body.stream.id).toBe(first.body.stream.id);
      expect(second.body.stream.visibility).toBe('PUBLIC');
      expect(fx.created).toHaveLength(1);
    });

    it.each([
      ['another racquet sport', 'friendlyCreator', () => ({ matchId: RACQUET_MATCHES.tennisFriendly, visibility: 'TOURNAMENT', sport: 'TENNIS' }), 400, 'SPORT_NOT_AVAILABLE'],
      ['a sport that does not exist', 'owner', () => ({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'SQUASH' }), 400, 'SPORT_NOT_AVAILABLE'],
      ['a lower-case sport code', 'owner', () => ({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'badminton' }), 400, 'SPORT_NOT_AVAILABLE'],
      ['a non-string sport', 'owner', () => ({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 7 }), 400, 'INVALID_REQUEST'],
      ['FOLLOWERS', 'owner', () => ({ matchId: LIVE_COMP().ssm, visibility: 'FOLLOWERS', sport: 'BADMINTON' }), 400, 'INVALID_REQUEST'],
      ['PUBLIC for a friendly', 'friendlyCreator', () => ({ matchId: RACQUET_MATCHES.friendly, visibility: 'PUBLIC', sport: 'BADMINTON' }), 400, 'INVALID_REQUEST'],
      ['a finished match', 'friendlyCreator', () => ({ matchId: RACQUET_MATCHES.finishedFriendly, visibility: 'TOURNAMENT', sport: 'BADMINTON' }), 400, 'INVALID_REQUEST'],
      ['a stranger', 'stranger', () => ({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' }), 403, 'FORBIDDEN'],
      ['a player of the match', 'matchPlayer', () => ({ matchId: LIVE_COMP().ssm, visibility: 'TOURNAMENT', sport: 'BADMINTON' }), 403, 'FORBIDDEN'],
      ['a revoked organiser', 'revokedOrganiser', () => ({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' }), 403, 'FORBIDDEN'],
      ['an official of another fixture', 'compOfficial', () => ({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' }), 403, 'FORBIDDEN'],
      ['a friendly player who did not create it', 'friendlyPlayer', () => ({ matchId: RACQUET_MATCHES.friendly, visibility: 'TOURNAMENT', sport: 'BADMINTON' }), 403, 'FORBIDDEN'],
      ['an unknown sport match (no existence leak)', 'owner', () => ({ matchId: '00000000-0000-4000-8000-00000000dead', visibility: 'PUBLIC', sport: 'BADMINTON' }), 403, 'FORBIDDEN'],
      ['a sport match id sent as cricket', 'owner', () => ({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC' }), 403, 'FORBIDDEN'],
      ['a cricket match id sent as badminton', 'cricketScorer', () => ({ matchId: CRICKET.match, visibility: 'PUBLIC', sport: 'BADMINTON' }), 403, 'FORBIDDEN'],
    ] as const)('refuses %s', async (_label, role, body, status, code) => {
      const result = await call(fx.create, role, body());
      expect({ status: result.status, code: result.body.code }).toEqual({ status, code });
      expect(fx.created).toHaveLength(0);
      expect((await db.query('select 1 from public.match_streams')).rows).toHaveLength(0);
    });

    it('refuses a sport mismatch: a tennis match sent as badminton', async () => {
      // The tennis friendly's creator may score it, so only the sport check stops this.
      const result = await call(fx.create, 'friendlyCreator', { matchId: RACQUET_MATCHES.tennisFriendly, visibility: 'TOURNAMENT', sport: 'BADMINTON' });
      expect({ status: result.status, code: result.body.code, error: result.body.error }).toEqual({ status: 400, code: 'INVALID_REQUEST', error: 'This match belongs to a different sport.' });
    });

    it('refuses with MINUTES_BUDGET_EXCEEDED when the competition owner has no minutes left, shared with cricket', async () => {
      // A long ended cricket stream billed to the same account (a cricket friendly it created) uses up the shared monthly allowance.
      const friendlyMatch = '00000000-0000-4000-8000-00000000c021';
      await db.query(`insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by)
        values ($1, null, $2, $3, 'T20', 'PUBLIC', 'IN_PROGRESS', $4)`, [friendlyMatch, CRICKET.teamA, CRICKET.teamB, RACQUET_ACCOUNTS.owner]);
      try {
        // A 30-minute allowance and 30+ minutes of cricket this month (clipped to the UTC month start).
        await db.query(`insert into app_private.stream_allowances(account_id, monthly_minutes) values ($1, 30)`, [RACQUET_ACCOUNTS.owner]);
        await db.query(`insert into public.match_streams(match_id, status, visibility, started_at, ended_at)
          values ($1, 'ENDED', 'PUBLIC', greatest(date_trunc('month', now() at time zone 'utc') at time zone 'utc', now() - interval '45 minutes'), now())`, [friendlyMatch]);
        const owner = (await db.query<{ billing_owner_id: string }>('select billing_owner_id from public.match_streams')).rows[0].billing_owner_id;
        expect(owner).toBe(RACQUET_ACCOUNTS.owner);
        const result = await call(fx.create, 'organiser', { matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' });
        expect(result.status).toBe(429);
        expect(result.body.code).toBe('MINUTES_BUDGET_EXCEEDED');
        expect(result.body.usage.remainingMinutes).toBe(0);
        expect(fx.created).toHaveLength(0);
      } finally {
        await db.query('delete from public.match_streams where match_id = $1', [friendlyMatch]);
        await db.query('delete from public.matches where id = $1', [friendlyMatch]);
      }
    });

    it('treats a cricket request without sport exactly as before (row, provider ids, response shape)', async () => {
      const result = await call(fx.create, 'cricketScorer', { matchId: CRICKET.match, visibility: 'TOURNAMENT' });
      expect(result.status).toBe(200);
      expect(Object.keys(result.body.stream)).toEqual(['id', 'matchId', 'sport', 'status', 'visibility', 'playbackUrl', 'replayUrl', 'startedAt', 'endedAt', 'createdAt', 'endReason']
        .filter(key => key in result.body.stream));
      expect(result.body.stream).toMatchObject({ matchId: CRICKET.match, sport: 'CRICKET', visibility: 'TOURNAMENT' });
      // No `sport` key in the provider ids: the live input meta stays sportstage-match-<id>.
      expect(fx.created).toEqual([{ streamId: result.body.stream.id, matchId: CRICKET.match, requireSignedURLs: true }]);
      const [row] = (await db.query<Record<string, unknown>>('select match_id, sport_scoring_match_id, sport, billing_owner_id from public.match_streams')).rows;
      expect(row).toEqual({ match_id: CRICKET.match, sport_scoring_match_id: null, sport: 'CRICKET', billing_owner_id: CRICKET.owner });
    });
  });

  describe('stream-credentials and stream-end', () => {
    async function liveStream(role: RacquetRole = 'organiser', matchId = LIVE_COMP().ssm, visibility = 'PUBLIC') {
      const created = await call(fx.create, role, { matchId, visibility, sport: 'BADMINTON' });
      expect(created.status).toBe(200);
      return created.body.stream.id as string;
    }

    it('hands RTMPS credentials to the streamers of the match only, and never logs the key', async () => {
      const streamId = await liveStream();
      for (const role of ['owner', 'organiser', 'official'] as const) {
        const result = await call(fx.credentials, role, { streamId });
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ rtmpsUrl: 'rtmps://live.cloudflare.com:443/live/', streamKey: 'never-logged-key' });
      }
      for (const role of ['stranger', 'matchPlayer', 'entrant', 'compOfficial', 'revokedOrganiser', 'friendlyCreator'] as const) {
        expect((await call(fx.credentials, role, { streamId })).body.code, role).toBe('FORBIDDEN');
      }
      expect(JSON.stringify(fx.log.mock.calls)).not.toContain('never-logged-key');
    });

    it('lets the friendly creator end their stream, not its other player', async () => {
      const streamId = await liveStream('friendlyCreator', RACQUET_MATCHES.friendly, 'TOURNAMENT');
      expect((await call(fx.end, 'friendlyPlayer', { streamId })).body.code).toBe('FORBIDDEN');
      const ended = await call(fx.end, 'friendlyCreator', { streamId });
      expect(ended.status).toBe(200);
      expect(ended.body.stream).toMatchObject({ status: 'ENDED', endReason: 'USER', matchId: RACQUET_MATCHES.friendly, sport: 'BADMINTON' });
      expect(fx.disabled).toHaveLength(1);
      expect((await call(fx.credentials, 'friendlyCreator', { streamId })).body.code).toBe('ALREADY_ENDED');
      // Ending again is a no-op, and the match is free for a new stream.
      expect((await call(fx.end, 'friendlyCreator', { streamId })).status).toBe(200);
      expect(fx.disabled).toHaveLength(1);
      expect((await call(fx.create, 'friendlyCreator', { matchId: RACQUET_MATCHES.friendly, visibility: 'TOURNAMENT', sport: 'BADMINTON' })).body.stream.id).not.toBe(streamId);
    });

    it('lets an organiser end a stream started by the fixture official', async () => {
      const streamId = await liveStream('official');
      const ended = await call(fx.end, 'organiser', { streamId });
      expect(ended.body.stream.status).toBe('ENDED');
      expect((await db.query('select ended_by from public.match_streams where id = $1', [streamId])).rows).toEqual([{ ended_by: RACQUET_ACCOUNTS.organiser }]);
    });
  });

  describe('stream-playback (RLS audience before signing)', () => {
    async function provisionedStream(visibility: 'PUBLIC' | 'TOURNAMENT', matchId = LIVE_COMP().ssm, role: RacquetRole = 'owner') {
      const created = await call(fx.create, role, { matchId, visibility, sport: 'BADMINTON' });
      return created.body.stream.id as string;
    }

    it('gives a PUBLIC badminton stream its plain URL to any signed-in viewer', async () => {
      const streamId = await provisionedStream('PUBLIC');
      const result = await call(fx.playback, 'stranger', { streamId, kind: 'live' });
      expect(result.status).toBe(200);
      expect(result.body.url).toMatch(/^https:\/\/customer-test\.cloudflarestream\.com\/input\d+\/manifest\/video\.m3u8$/);
    });

    it('signs a TOURNAMENT stream for insiders and hides it from strangers as NOT_FOUND', async () => {
      const streamId = await provisionedStream('TOURNAMENT');
      for (const role of ['squadMember', 'entrant', 'matchPlayer', 'compOfficial'] as const) {
        const result = await call(fx.playback, role, { streamId, kind: 'live' });
        expect(result.body.url, role).toMatch(/\/signed\.input\d+\/manifest/);
      }
      for (const role of ['stranger', 'revokedOrganiser', 'friendlyCreator'] as const) {
        expect((await call(fx.playback, role, { streamId, kind: 'live' })).body.code, role).toBe('NOT_FOUND');
      }
    });

    it('keeps a friendly stream to its creator and players', async () => {
      const streamId = await provisionedStream('TOURNAMENT', RACQUET_MATCHES.friendly, 'friendlyCreator');
      expect((await call(fx.playback, 'friendlyPlayer', { streamId, kind: 'live' })).status).toBe(200);
      expect((await call(fx.playback, 'owner', { streamId, kind: 'live' })).body.code).toBe('NOT_FOUND');
    });
  });

  describe('stream-sweep over badminton rows (unchanged code, new rows)', () => {
    it('ends an over-length badminton stream (EXPIRED) and one past its owner allowance (ALLOWANCE), naming the sport to Cloudflare', async () => {
      const long = await call(fx.create, 'owner', { matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' });
      const friendly = await call(fx.create, 'friendlyCreator', { matchId: RACQUET_MATCHES.friendly, visibility: 'TOURNAMENT', sport: 'BADMINTON' });
      await db.query(`update public.match_streams set status = 'LIVE', started_at = now() - interval '7 hours' where id = $1`, [long.body.stream.id]);
      await db.query(`update public.match_streams set status = 'LIVE', started_at = now() - interval '20 minutes' where id = $1`, [friendly.body.stream.id]);
      await db.query('insert into app_private.stream_allowances(account_id, monthly_minutes) values ($1, 0)', [RACQUET_ACCOUNTS.friendlyCreator]);
      const secret = 's'.repeat(40);
      const disabled: StreamIds[] = [];
      const sweep = createStreamSweepHandler({
        store: createStreamStore(new RestClient(db, SERVICE)), sweepSecret: secret, now: () => new Date(),
        cloudflare: { ...fx.cloudflare, disableLiveInput: async (_uid: string, ids: StreamIds) => { disabled.push(ids); } },
      });
      const response = await sweep(new Request('https://example.test/functions/v1/stream-sweep', { method: 'POST', headers: { authorization: `Bearer ${secret}` } }));
      expect(await response.json()).toMatchObject({ ended: 2, failed: 0 });
      const rows = (await db.query<{ id: string; status: string; end_reason: string }>('select id, status, end_reason from public.match_streams order by end_reason')).rows;
      expect(rows).toEqual([
        { id: friendly.body.stream.id, status: 'ENDED', end_reason: 'ALLOWANCE' },
        { id: long.body.stream.id, status: 'ENDED', end_reason: 'EXPIRED' },
      ]);
      expect(disabled.map(ids => [ids.matchId, ids.sport]).sort()).toEqual([[LIVE_COMP().ssm, 'BADMINTON'], [RACQUET_MATCHES.friendly, 'BADMINTON']].sort());
    });
  });

  describe('the app reading the same rows', () => {
    it('guest: finds the PUBLIC stream through streamApi and the badge query, with the HEADLINE score', async () => {
      const created = await call(fx.create, 'organiser', { matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' });
      await db.query(`update public.match_streams set status = 'LIVE', started_at = now()`);
      const rest = signInApp('guest');
      const stream = await streamApi.getForMatch(LIVE_COMP().ssm, 'BADMINTON');
      expect(stream).toMatchObject({ id: created.body.stream.id, matchId: LIVE_COMP().ssm, sport: 'BADMINTON', status: 'LIVE', visibility: 'PUBLIC' });
      expect(stream?.playbackUrl).toMatch(/^https:\/\/customer-test/);
      // Cricket lookup of the same id finds nothing (different column).
      expect(await streamApi.getForMatch(LIVE_COMP().ssm)).toBeUndefined();
      const ids = await loadLiveVideoMatchIds(rest as never, [LIVE_COMP().ssm, competitionByKey('PRIVATE/LIVE').ssm, RACQUET_MATCHES.friendly], 'BADMINTON');
      expect([...ids!]).toEqual([LIVE_COMP().ssm]);
      const score = await loadGuestRacquetScore(rest as never, LIVE_COMP().ssm, 'BADMINTON');
      expect(score?.sides.map(side => [side.name, side.unitsWon, side.currentScore])).toEqual([['Match Player', 1, '11'], ['Opponent', 0, '9']]);
      expect(score?.detail).toBe('HEADLINE');
    });

    it('guest: a TOURNAMENT or friendly stream looks exactly like no stream', async () => {
      await call(fx.create, 'organiser', { matchId: LIVE_COMP().ssm, visibility: 'TOURNAMENT', sport: 'BADMINTON' });
      await call(fx.create, 'friendlyCreator', { matchId: RACQUET_MATCHES.friendly, visibility: 'TOURNAMENT', sport: 'BADMINTON' });
      await db.query(`update public.match_streams set status = 'LIVE', started_at = now()`);
      const rest = signInApp('guest');
      expect(await streamApi.getForMatch(LIVE_COMP().ssm, 'BADMINTON')).toBeUndefined();
      expect(await streamApi.getForMatch(RACQUET_MATCHES.friendly, 'BADMINTON')).toBeUndefined();
      expect(await streamApi.getForMatch('00000000-0000-4000-8000-00000000dead', 'BADMINTON')).toBeUndefined();
      expect([...(await loadLiveVideoMatchIds(rest as never, [LIVE_COMP().ssm, RACQUET_MATCHES.friendly], 'BADMINTON'))!]).toEqual([]);
      // Guests cannot call the stream functions at all.
      await expect(streamApi.create({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    });

    it('signed in: streamApi create/credentials/end and a report, with the contract error codes', async () => {
      signInApp('organiser');
      const created = await streamApi.create({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'BADMINTON' });
      expect(created.stream.sport).toBe('BADMINTON');
      await expect(streamApi.create({ matchId: LIVE_COMP().ssm, visibility: 'PUBLIC', sport: 'TENNIS' }))
        .rejects.toMatchObject({ name: 'StreamApiError', code: 'SPORT_NOT_AVAILABLE' });
      expect((await streamApi.credentials(created.stream.id, 1)).rtmpsUrl).toMatch(/^rtmps:/);

      signInApp('stranger');
      await expect(streamApi.end(created.stream.id)).rejects.toBeInstanceOf(StreamApiError);
      await streamApi.report({ streamId: created.stream.id, reason: 'NOT_THIS_MATCH' });
      await streamApi.report({ streamId: created.stream.id, reason: 'NOT_THIS_MATCH', details: 'again' });
      expect((await db.query('select reason, reporter_id from public.stream_reports')).rows)
        .toEqual([{ reason: 'NOT_THIS_MATCH', reporter_id: RACQUET_ACCOUNTS.stranger }]);

      signInApp('organiser');
      expect((await streamApi.end(created.stream.id)).status).toBe('ENDED');
    });
  });

  it('stays consistent with the database role grants (sanity)', async () => {
    const rows = await runAs<{ ok: boolean }>(db, SERVICE, 'select public.get_stream_billing_owner_for_sport($1) is not null as ok', [LIVE_COMP().ssm]);
    expect(rows).toEqual([{ ok: true }]);
  });
});
