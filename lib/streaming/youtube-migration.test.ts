import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { RACQUET_ACCOUNTS, competitionByKey, seedRacquetData } from '@/lib/streaming/scale/racquetFixture';
import { ANON, SERVICE, applyMigrations, createDbBefore, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';

/**
 * 20261217090000_youtube_streaming.sql on PGlite (Y1 of
 * docs/streaming/youtube-streaming-requirements.md). Every earlier migration
 * is applied, cricket and badminton Cloudflare streams are created as the
 * "production" rows, then this migration (and any later ones) runs on top.
 */

const YOUTUBE = '20261217090000_youtube_streaming.sql';
/** streamApi MATCH_STREAM_COLUMNS (importing streamApi would load React Native). */
const MATCH_STREAM_COLUMNS = 'id, match_id, sport_scoring_match_id, sport, status, visibility, playback_url, replay_url, started_at, ended_at, created_at, end_reason, provider, youtube_video_id, youtube_channel_kind, youtube_channel_title, youtube_embeddable, youtube_latency, burned_in_score';
const SERVER_ONLY = ['youtube_stream_id', 'youtube_connection_id', 'youtube_made_for_kids', 'provider_input_id', 'billing_owner_id'];

const id = (n: number) => `00000000-0000-4000-8000-${(0x7000 + n).toString(16).padStart(12, '0')}`;
const cricketOwner = id(1);
const cricketScorer = id(2);
const organiserB = id(3);
const tournament = id(10);
const teamA = id(11);
const teamB = id(12);
const cricketPublic = id(20);
const cricketPublic2 = id(21);
const cricketPrivate = id(22);
const oldCricketStream = id(30);
const oldCricketTournamentStream = id(31);
const oldBadmintonStream = id(32);
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const VERIFIER = 'v'.repeat(43);

const user = (name: string, account: string): Persona => ({ name, account, role: 'authenticated' });
const owner = user('cricketOwner', cricketOwner);
const scorer = user('cricketScorer', cricketScorer);
const other = user('organiserB', organiserB);

let db: PGlite;
let droppedProviderCheck: string[] = [];
let publicComp: ReturnType<typeof competitionByKey>;

const as = <T extends Record<string, unknown>>(persona: Persona, sql: string, params: unknown[] = []) => runAs<T>(db, persona, sql, params);

const checkConstraints = async (column: string) =>
  (await db.query<{ conname: string }>(`select c.conname from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
    where c.conrelid = 'public.match_streams'::regclass and c.contype = 'c' and a.attname = $1 order by c.conname`, [column])).rows.map(row => row.conname);

async function saveConnection(account: string, overrides: { live?: boolean; embed?: boolean; blocked?: boolean } = {}) {
  const [row] = await as<{ id: string }>(SERVICE, `select public.youtube_save_connection($1, 'UCchannel000001', 'Club TV',
    'Y2lwaGVydGV4dC1ub3QtYS10b2tlbg==', 'aXYtMTIzNDU2Nzg5', array['https://www.googleapis.com/auth/youtube.force-ssl'], $2, $3, $4) as id`,
  [account, overrides.live ?? true, overrides.embed ?? true, overrides.blocked ?? false]);
  return row.id;
}

async function insertYouTubeStream(matchId: string, fields: Record<string, unknown> = {}) {
  const row = {
    match_id: matchId, visibility: 'PUBLIC', provider: 'YOUTUBE', status: 'CREATED', created_by: cricketScorer,
    youtube_channel_kind: 'SPORTSTAGE', youtube_latency: 'low', youtube_made_for_kids: false, ...fields,
  };
  const keys = Object.keys(row);
  const [inserted] = await as<{ id: string }>(SERVICE, `insert into public.match_streams(${keys.join(', ')})
    values (${keys.map((_, i) => `$${i + 1}`).join(', ')}) returning id`, Object.values(row));
  return inserted.id;
}

describe('YouTube streaming migration (all migrations on PGlite)', () => {
  beforeAll(async () => {
    const created = await createDbBefore(YOUTUBE);
    db = created.db;
    await seedRacquetData(db);
    publicComp = competitionByKey('PUBLIC/LIVE');
    // Production-like Cloudflare rows before this migration.
    await db.exec(`
      insert into auth.users(id) values ('${cricketOwner}'), ('${cricketScorer}'), ('${organiserB}');
      insert into public.profiles(id, display_name) values ('${cricketOwner}', 'Owner'), ('${cricketScorer}', 'Scorer'), ('${organiserB}', 'Other');
      insert into public.tournaments(id, name, format, start_date, created_by, visibility, guest_viewing)
        values ('${tournament}', 'Cup', 'T20', '2026-12-01', '${cricketOwner}', 'PUBLIC', true);
      insert into public.tournament_members(tournament_id, account_id, role, status) values ('${tournament}', '${cricketScorer}', 'SCORER', 'ACTIVE');
      insert into public.teams(id, tournament_id, name, short_name, color_hex) values
        ('${teamA}', '${tournament}', 'Alpha', 'ALP', '#112233'), ('${teamB}', '${tournament}', 'Beta', 'BET', '#445566');
      insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by) values
        ('${cricketPublic}', '${tournament}', '${teamA}', '${teamB}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${cricketOwner}'),
        ('${cricketPublic2}', '${tournament}', '${teamA}', '${teamB}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${cricketOwner}'),
        ('${cricketPrivate}', '${tournament}', '${teamA}', '${teamB}', 'T20', 'PRIVATE', 'IN_PROGRESS', '${cricketOwner}');
      insert into public.match_streams(id, match_id, status, visibility, provider_input_id, started_at, created_by) values
        ('${oldCricketStream}', '${cricketPublic}', 'LIVE', 'PUBLIC', 'inputaaaa0001', now(), '${cricketScorer}'),
        ('${oldCricketTournamentStream}', '${cricketPrivate}', 'LIVE', 'TOURNAMENT', 'inputaaaa0002', now(), '${cricketScorer}');
      insert into public.match_streams(id, sport_scoring_match_id, sport, status, visibility, provider_input_id, started_at, created_by)
        values ('${oldBadmintonStream}', '${publicComp.ssm}', 'BADMINTON', 'LIVE', 'PUBLIC', 'inputbbbb0001', now(), '${RACQUET_ACCOUNTS.owner}');`);
    droppedProviderCheck = await checkConstraints('provider');
    await applyMigrations(db, created.remaining);
    // Stand-ins for Vault and pg_net so request_stream_sweep can be observed.
    await db.exec(`
      create schema if not exists vault; create table vault.decrypted_secrets(name text, decrypted_secret text);
      insert into vault.decrypted_secrets values ('stream_sweep_url', 'https://example.test/sweep'), ('stream_sweep_secret', 'secret');
      create schema if not exists net; create table net.calls(url text);
      create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer) returns bigint
        language sql as $$ insert into net.calls values (url) returning 1::bigint $$;`);
  }, 180_000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    await db.exec(`delete from public.match_streams where provider = 'YOUTUBE';
      delete from app_private.youtube_connections; delete from app_private.youtube_oauth_states; delete from net.calls;
      delete from app_private.youtube_pending_connections; delete from app_private.youtube_blocked_channels;`);
  });

  describe('match_streams', () => {
    it('replaced the generated provider check, found by column', async () => {
      expect(droppedProviderCheck).toEqual(['match_streams_provider_check']);
      expect(await checkConstraints('provider')).toEqual([
        'match_streams_provider_allowed', 'match_streams_youtube_fields', 'match_streams_youtube_public_only']);
    });

    it('keeps old cricket and badminton rows on Cloudflare with no YouTube fields', async () => {
      const rows = (await db.query<Record<string, unknown>>(`select id, provider, youtube_video_id, youtube_stream_id, youtube_channel_kind,
        youtube_channel_title, youtube_embeddable, youtube_latency, burned_in_score, youtube_connection_id, youtube_made_for_kids, provider_input_id
        from public.match_streams order by id`)).rows;
      expect(rows.map(row => row.id)).toEqual([oldCricketStream, oldCricketTournamentStream, oldBadmintonStream]);
      for (const row of rows) {
        expect(row).toMatchObject({
          provider: 'CLOUDFLARE', youtube_video_id: null, youtube_stream_id: null, youtube_channel_kind: null, youtube_channel_title: null,
          youtube_embeddable: null, youtube_latency: null, burned_in_score: false, youtube_connection_id: null, youtube_made_for_kids: null,
        });
        expect(row.provider_input_id).toMatch(/^input/);
      }
      // Audience unchanged: guests see the public streams only.
      expect((await as<{ id: string }>(ANON, 'select id from public.match_streams order by id')).map(row => row.id))
        .toEqual([oldCricketStream, oldBadmintonStream]);
    });

    it('still accepts Cloudflare inserts that name no provider', async () => {
      const [row] = await as<{ provider: string; burned_in_score: boolean }>(SERVICE,
        `insert into public.match_streams(match_id, visibility, created_by) values ($1, 'TOURNAMENT', $2) returning provider, burned_in_score`,
        [cricketPublic2, cricketScorer]);
      expect(row).toEqual({ provider: 'CLOUDFLARE', burned_in_score: false });
      await db.query('delete from public.match_streams where match_id = $1', [cricketPublic2]);
    });

    it('lets YouTube carry PUBLIC streams only', async () => {
      await expect(insertYouTubeStream(cricketPrivate, { visibility: 'TOURNAMENT' })).rejects.toThrow(/match_streams_youtube_public_only/);
      await expect(insertYouTubeStream(cricketPublic2, { visibility: 'FOLLOWERS' })).rejects.toThrow(/match_streams_youtube_public_only/);
      await expect(insertYouTubeStream(cricketPublic2, { provider: 'TWITCH' })).rejects.toThrow(/match_streams_provider_allowed/);
      const streamId = await insertYouTubeStream(cricketPublic2);
      await expect(db.query(`update public.match_streams set visibility = 'TOURNAMENT' where id = $1`, [streamId]))
        .rejects.toThrow(/match_streams_youtube_public_only/);
    });

    it('keeps YouTube fields off Cloudflare rows and requires them on YouTube rows', async () => {
      await expect(db.query(`insert into public.match_streams(match_id, visibility, youtube_video_id) values ($1, 'PUBLIC', 'abcdefghijk')`, [cricketPublic2]))
        .rejects.toThrow(/match_streams_youtube_fields/);
      await expect(insertYouTubeStream(cricketPublic2, { youtube_latency: null })).rejects.toThrow(/match_streams_youtube_fields/);
      await expect(insertYouTubeStream(cricketPublic2, { youtube_made_for_kids: null })).rejects.toThrow(/match_streams_youtube_fields/);
      await expect(insertYouTubeStream(cricketPublic2, { provider_input_id: 'inputcccc0001' })).rejects.toThrow(/match_streams_youtube_fields/);
      await expect(insertYouTubeStream(cricketPublic2, { youtube_latency: 'fast' })).rejects.toThrow(/youtube_latency/);
      await expect(insertYouTubeStream(cricketPublic2, { youtube_channel_kind: 'PERSONAL' })).rejects.toThrow(/youtube_channel_kind/);
      await expect(insertYouTubeStream(cricketPublic2, { youtube_video_id: 'bad id!' })).rejects.toThrow(/youtube_video_id/);
      const connection = await saveConnection(cricketOwner);
      await expect(insertYouTubeStream(cricketPublic2, { youtube_connection_id: connection }))
        .rejects.toThrow(/match_streams_youtube_organiser_connection/);
    });

    it('shares the one-active-stream-per-match rule with Cloudflare', async () => {
      await expect(insertYouTubeStream(cricketPublic)).rejects.toMatchObject({ code: '23505' });
      await insertYouTubeStream(competitionByKey('PUBLIC/PUBLISHED').ssm, { match_id: null, sport_scoring_match_id: competitionByKey('PUBLIC/PUBLISHED').ssm, sport: 'BADMINTON' });
    });

    it('grants the client columns to everyone who may see the stream, never the server-only ones', async () => {
      const connection = await saveConnection(cricketOwner);
      await insertYouTubeStream(cricketPublic2, {
        youtube_channel_kind: 'ORGANISER', youtube_connection_id: connection, youtube_channel_title: 'Club TV',
        youtube_video_id: 'abcdefghijk', youtube_stream_id: 'stream-123456', youtube_embeddable: true, burned_in_score: true,
      });
      for (const persona of [ANON, other, scorer]) {
        const rows = await as<Record<string, unknown>>(persona, `select ${MATCH_STREAM_COLUMNS} from public.match_streams where match_id = $1`, [cricketPublic2]);
        expect(rows).toEqual([expect.objectContaining({
          provider: 'YOUTUBE', youtube_video_id: 'abcdefghijk', youtube_channel_kind: 'ORGANISER', youtube_channel_title: 'Club TV',
          youtube_embeddable: true, youtube_latency: 'low', burned_in_score: true,
        })]);
        for (const column of SERVER_ONLY) {
          await expect(as(persona, `select ${column} from public.match_streams`), `${persona.name} ${column}`).rejects.toThrow(/permission denied/);
        }
      }
      // Clients still cannot write.
      await expect(as(scorer, `update public.match_streams set burned_in_score = false`)).rejects.toThrow(/permission denied/);
    });

    it('wakes the sweep every minute while a YouTube stream is active', async () => {
      await db.query('select app_private.request_stream_sweep()');
      expect((await db.query('select * from net.calls')).rows).toHaveLength(0);
      const streamId = await insertYouTubeStream(cricketPublic2);
      await db.query('select app_private.request_stream_sweep()');
      expect((await db.query('select url from net.calls')).rows).toEqual([{ url: 'https://example.test/sweep' }]);
      await db.query(`update public.match_streams set status = 'ENDED', ended_at = now() where id = $1`, [streamId]);
      await db.query('delete from net.calls');
      await db.query('select app_private.request_stream_sweep()');
      expect((await db.query('select * from net.calls')).rows).toHaveLength(0);
    });
  });

  describe('youtube_connections', () => {
    it('is unreadable and unwritable by clients', async () => {
      await saveConnection(cricketOwner);
      for (const persona of [ANON, owner]) {
        await expect(as(persona, 'select * from app_private.youtube_connections')).rejects.toThrow(/permission denied/);
        await expect(as(persona, 'select * from app_private.youtube_oauth_states')).rejects.toThrow(/permission denied/);
        for (const call of [
          `select * from public.youtube_get_connection('${cricketOwner}')`,
          `select public.youtube_delete_connection('${cricketOwner}')`,
          `select * from public.youtube_consume_oauth_state('${HASH_A}')`,
          `select public.youtube_create_oauth_state('${cricketOwner}', '${HASH_A}', null, 'native')`,
          `select public.youtube_update_connection('${id(99)}', true, true, false, null)`,
          `select public.youtube_save_connection('${cricketOwner}', 'UCx00001', 't', 'Y2lwaGVydGV4dC1ub3QtYS10b2tlbg==', 'aXYtMTIzNDU2Nzg5', '{}', true, true, false)`,
        ]) await expect(as(persona, call), `${persona.name}: ${call}`).rejects.toThrow(/permission denied/);
      }
    });

    it('get_my_youtube_connection returns only the caller\'s own connection, never tokens', async () => {
      await saveConnection(cricketOwner, { embed: false });
      const [mine] = await as<{ value: Record<string, unknown> }>(owner, 'select public.get_my_youtube_connection() as value');
      expect(mine.value).toEqual({
        status: 'CONNECTED', channelId: 'UCchannel000001', channelTitle: 'Club TV', liveReady: true, embedReady: false, liveBlocked: false,
        connectedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      });
      expect(JSON.stringify(mine.value)).not.toMatch(/Y2lwaGVy|aXYt|force-ssl/);
      const [theirs] = await as<{ value: Record<string, unknown> }>(other, 'select public.get_my_youtube_connection() as value');
      expect(theirs.value).toBeNull();
      await expect(as(ANON, 'select public.get_my_youtube_connection()')).rejects.toThrow(/permission denied/);
    });

    it('keeps one connection per account; reconnecting replaces it and clears NEEDS_RECONNECT', async () => {
      const first = await saveConnection(cricketOwner, { live: false });
      await as(SERVICE, `select public.youtube_update_connection($1, null, null, null, 'NEEDS_RECONNECT')`, [first]);
      const [needs] = await as<{ status: string; live_ready: boolean }>(SERVICE, 'select status, live_ready from public.youtube_get_connection($1)', [cricketOwner]);
      expect(needs).toEqual({ status: 'NEEDS_RECONNECT', live_ready: false });
      const second = await saveConnection(cricketOwner);
      expect(second).toBe(first);
      const rows = await as<{ id: string; status: string; live_ready: boolean }>(SERVICE, 'select id, status, live_ready from public.youtube_get_connection(p_connection_id => $1)', [first]);
      expect(rows).toEqual([{ id: first, status: 'CONNECTED', live_ready: true }]);
      expect(await as(SERVICE, 'select * from public.youtube_get_connection()')).toEqual([]);
    });

    it('is deleted on disconnect and with the account; streams keep their row', async () => {
      const connection = await saveConnection(organiserB);
      const streamId = await insertYouTubeStream(cricketPublic2, { youtube_channel_kind: 'ORGANISER', youtube_connection_id: connection });
      await db.query('delete from auth.users where id = $1', [organiserB]);
      expect(await as(SERVICE, 'select * from public.youtube_get_connection($1)', [organiserB])).toEqual([]);
      expect((await db.query('select youtube_connection_id from public.match_streams where id = $1', [streamId])).rows)
        .toEqual([{ youtube_connection_id: null }]);
      await db.exec(`insert into auth.users(id) values ('${organiserB}'); insert into public.profiles(id, display_name) values ('${organiserB}', 'Other');`);

      await saveConnection(cricketOwner);
      const [deleted] = await as<{ value: boolean }>(SERVICE, 'select public.youtube_delete_connection($1) as value', [cricketOwner]);
      expect(deleted.value).toBe(true);
      const [again] = await as<{ value: boolean }>(SERVICE, 'select public.youtube_delete_connection($1) as value', [cricketOwner]);
      expect(again.value).toBe(false);
    });
  });

  describe('youtube_oauth_states', () => {
    it('is consumed exactly once', async () => {
      const [created] = await as<{ value: string }>(SERVICE, `select public.youtube_create_oauth_state($1, $2, $3, 'web') as value`, [cricketOwner, HASH_A, VERIFIER]);
      const expires = new Date(created.value).getTime();
      expect(expires - Date.now()).toBeGreaterThan(9 * 60_000);
      expect(expires - Date.now()).toBeLessThanOrEqual(10 * 60_000);
      expect(await as(SERVICE, 'select * from public.youtube_consume_oauth_state($1)', [HASH_A]))
        .toEqual([{ account_id: cricketOwner, code_verifier: VERIFIER, return_to: 'web' }]);
      expect(await as(SERVICE, 'select * from public.youtube_consume_oauth_state($1)', [HASH_A])).toEqual([]);
      expect(await as(SERVICE, 'select * from public.youtube_consume_oauth_state($1)', [HASH_B])).toEqual([]);
    });

    it('refuses expired states and malformed values', async () => {
      await as(SERVICE, `select public.youtube_create_oauth_state($1, $2, null, null)`, [cricketOwner, HASH_B]);
      await db.query(`update app_private.youtube_oauth_states set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'`);
      expect(await as(SERVICE, 'select * from public.youtube_consume_oauth_state($1)', [HASH_B])).toEqual([]);
      await expect(as(SERVICE, `select public.youtube_create_oauth_state($1, 'not-a-hash', null, 'native')`, [cricketOwner])).rejects.toThrow(/check/);
      await expect(as(SERVICE, `select public.youtube_create_oauth_state($1, $2, 'short', 'native')`, [cricketOwner, HASH_A])).rejects.toThrow(/check/);
      await expect(as(SERVICE, `select public.youtube_create_oauth_state($1, $2, null, 'elsewhere')`, [cricketOwner, HASH_A])).rejects.toThrow(/check/);
    });

    it('cleans up expired states and keeps only an account\'s newest few', async () => {
      for (let i = 0; i < 7; i += 1) {
        await as(SERVICE, `select public.youtube_create_oauth_state($1, $2, null, 'native')`, [cricketOwner, i.toString(16).repeat(64)]);
      }
      const [{ count }] = (await db.query<{ count: number }>('select count(*)::int as count from app_private.youtube_oauth_states')).rows;
      expect(count).toBe(5);
    });
  });

  describe('review fixes', () => {
    const pending = (account: string, nonceHash: string, blocked = false) => as(SERVICE, `select public.youtube_save_pending_connection($1, $2, 'UCpending0001', 'New TV',
      'Y2lwaGVydGV4dC1ub3QtYS10b2tlbg==', 'aXYtMTIzNDU2Nzg5', '{}', true, false, $3) as value`, [account, nonceHash, blocked]);

    it('parks pending connections out of reach of streaming, taken exactly once', async () => {
      await pending(cricketOwner, HASH_A);
      expect(await as(SERVICE, 'select * from public.youtube_get_connection($1)', [cricketOwner])).toEqual([]);
      const [mine] = await as<{ value: unknown }>(owner, 'select public.get_my_youtube_connection() as value');
      expect(mine.value).toBeNull();
      const [taken] = await as<Record<string, unknown>>(SERVICE, 'select * from public.youtube_take_pending_connection($1)', [HASH_A]);
      expect(taken).toMatchObject({ account_id: cricketOwner, channel_id: 'UCpending0001', embed_ready: false, expired: false });
      expect(await as(SERVICE, 'select * from public.youtube_take_pending_connection($1)', [HASH_A])).toEqual([]);
      // A newer callback for the same account replaces the parked one.
      await pending(cricketOwner, HASH_A);
      await pending(cricketOwner, HASH_B);
      expect(await as(SERVICE, 'select * from public.youtube_take_pending_connection($1)', [HASH_A])).toEqual([]);
      await db.query(`update app_private.youtube_pending_connections set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'`);
      const [expired] = await as<{ expired: boolean }>(SERVICE, 'select expired from public.youtube_take_pending_connection($1)', [HASH_B]);
      expect(expired).toEqual({ expired: true });
      for (const persona of [ANON, owner]) {
        await expect(as(persona, 'select * from app_private.youtube_pending_connections')).rejects.toThrow(/permission denied/);
        await expect(as(persona, 'select * from app_private.youtube_blocked_channels')).rejects.toThrow(/permission denied/);
        for (const call of [`select * from public.youtube_take_pending_connection('${HASH_A}')`, `select public.youtube_is_blocked('${cricketOwner}')`,
          `select public.youtube_claim_readiness_check('${id(99)}')`]) await expect(as(persona, call), call).rejects.toThrow(/permission denied/);
      }
    });

    it('remembers a blocked channel after disconnect, until a successful check clears it', async () => {
      await saveConnection(cricketOwner, { live: false, embed: false, blocked: true });
      const blocked = async (account: string) => (await as<{ value: boolean }>(SERVICE, 'select public.youtube_is_blocked($1) as value', [account]))[0].value;
      expect(await blocked(cricketOwner)).toBe(true);
      await as(SERVICE, 'select public.youtube_delete_connection($1)', [cricketOwner]);
      expect(await blocked(cricketOwner)).toBe(true);
      // Another account connecting the same channel is blocked from the fallback too.
      await saveConnection(organiserB, { live: false, embed: false });
      expect(await blocked(organiserB)).toBe(true);
      // A check that shows the channel can stream clears it.
      await saveConnection(organiserB);
      expect(await blocked(organiserB)).toBe(false);
      expect(await blocked(cricketOwner)).toBe(false);
    });

    it('throttles readiness checks: one a minute, 20 a day', async () => {
      const connection = await saveConnection(cricketOwner);
      const claim = async () => (await as<{ value: string }>(SERVICE, 'select public.youtube_claim_readiness_check($1) as value', [connection]))[0].value;
      expect(await claim()).toBe('too_soon');
      await db.query(`update app_private.youtube_connections set checked_at = now() - interval '61 seconds'`);
      expect(await claim()).toBe('ok');
      expect(await claim()).toBe('too_soon');
      await db.query(`update app_private.youtube_connections set checked_at = now() - interval '2 minutes', checks_today = 20, checks_day = (now() at time zone 'UTC')::date`);
      expect(await claim()).toBe('daily_limit');
      await db.query(`update app_private.youtube_connections set checks_day = (now() at time zone 'UTC')::date - 1`);
      expect(await claim()).toBe('ok');
      expect(await as(SERVICE, `select public.youtube_claim_readiness_check('${id(99)}') as value`)).toEqual([{ value: 'missing' }]);
    });

    it('caps the SportStage channel at 8 active streams in the database, on insert and on re-route', async () => {
      const matchIds = Array.from({ length: 9 }, (_, i) => id(500 + i));
      await db.exec(`insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by) values
        ${matchIds.map(match => `('${match}', '${tournament}', '${teamA}', '${teamB}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${cricketOwner}')`).join(', ')}`);
      try {
        for (const match of matchIds.slice(0, 8)) await insertYouTubeStream(match);
        await expect(insertYouTubeStream(matchIds[8])).rejects.toMatchObject({ code: 'YTCAP' });
        const connection = await saveConnection(cricketOwner);
        const organiserStream = await insertYouTubeStream(matchIds[8], { youtube_channel_kind: 'ORGANISER', youtube_connection_id: connection });
        await expect(db.query(`update public.match_streams set youtube_channel_kind = 'SPORTSTAGE', youtube_connection_id = null where id = $1`, [organiserStream]))
          .rejects.toMatchObject({ code: 'YTCAP' });
        await db.query(`update public.match_streams set status = 'ENDED', ended_at = now() where match_id = $1`, [matchIds[0]]);
        await db.query(`update public.match_streams set youtube_channel_kind = 'SPORTSTAGE', youtube_connection_id = null where id = $1`, [organiserStream]);
        // Updates that do not add an active fallback stream are not blocked.
        await db.query(`update public.match_streams set status = 'LIVE' where match_id = $1`, [matchIds[1]]);
      } finally {
        await db.query(`delete from public.match_streams where provider = 'YOUTUBE'`);
        await db.query(`delete from public.matches where id = any($1::uuid[])`, [matchIds]);
      }
    });
  });
});
