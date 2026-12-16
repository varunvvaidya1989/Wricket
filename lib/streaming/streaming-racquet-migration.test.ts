import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';


/**
 * 20261216090000_streaming_racquet_sports.sql on PGlite (R1 of
 * docs/streaming/badminton-streaming-requirements.md). Every earlier migration
 * is applied first, cricket streams are created, then this migration and any
 * later ones run, so the cricket rows are the "production" rows the change
 * must leave untouched. Same Supabase stand-ins as
 * streaming-scale-migration.test.ts. Sport competition data is seeded with
 * triggers off (session_replication_role = replica): only rows and columns
 * the streaming rules read matter here, not the competition workflow.
 */

const MIGRATIONS_DIR = resolve(__dirname, '../../supabase/migrations');
/** streamApi MATCH_STREAM_COLUMNS (importing streamApi would load React Native). */
const MATCH_STREAM_COLUMNS = 'id, match_id, sport_scoring_match_id, sport, status, visibility, playback_url, replay_url, started_at, ended_at, created_at, end_reason';
const RACQUET = '20261216090000_streaming_racquet_sports.sql';

const SUPABASE_STUBS = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create role supabase_auth_admin; create role supabase_storage_admin;
  create schema auth; create schema storage; create schema extensions;
  create extension pg_trgm with schema extensions;
  create table auth.users(id uuid primary key default gen_random_uuid(), email text, phone text,
    raw_user_meta_data jsonb default '{}', raw_app_meta_data jsonb default '{}', email_confirmed_at timestamptz,
    phone_confirmed_at timestamptz, created_at timestamptz default now(), deleted_at timestamptz, is_anonymous boolean default false);
  create table auth.identities(id uuid primary key default gen_random_uuid(), user_id uuid, provider text, identity_data jsonb, email text);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon') $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  create table storage.buckets(id text primary key, name text, public boolean default false, file_size_limit bigint,
    allowed_mime_types text[], owner uuid, created_at timestamptz default now(), updated_at timestamptz default now());
  create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, owner_id text,
    metadata jsonb, created_at timestamptz default now(), updated_at timestamptz default now());
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  create function storage.filename(name text) returns text language sql immutable as $$ select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)] $$;
  create function storage.extension(name text) returns text language sql immutable as $$ select reverse(split_part(reverse(name), '.', 1)) $$;
  grant usage on schema auth, storage, extensions to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  create publication supabase_realtime;
  create function public.rls_auto_enable() returns void language sql as 'select';
`;

const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

// Accounts
const cricketOwner = id(1);
const cricketScorer = id(2);
const cricketStranger = id(3);
const compOwner = id(101);
const coOrganiser = id(102);
const official = id(103);
const entrant = id(104);
const matchPlayer = id(105);
const friendlyCreator = id(106);
const friendlyPlayer = id(107);
const stranger = id(108);
const ACCOUNTS = [cricketOwner, cricketScorer, cricketStranger, compOwner, coOrganiser, official, entrant, matchPlayer, friendlyCreator, friendlyPlayer, stranger];

// Cricket
const tournament = id(201);
const teamA = id(202);
const teamB = id(203);
const cricketPublic = id(204);
const cricketPrivate = id(205);
const cricketFriendly = id(206);
const cricketStreamPublic = id(301);
const cricketStreamTournament = id(302);
const cricketStreamFollowers = id(303);
const cricketStreamEnded = id(304);
const CRICKET_STREAMS = [cricketStreamPublic, cricketStreamTournament, cricketStreamFollowers, cricketStreamEnded];

// Sport competitions and matches
const publicComp = id(401);
const privateComp = id(402);
const regOpenComp = id(403);
const entryA = id(411);
const entryB = id(412);
const privEntryA = id(413);
const privEntryB = id(414);
const regEntryA = id(415);
const regEntryB = id(416);
const fxPublic = id(421);
const fxPrivate = id(422);
const fxRegOpen = id(423);
const ssmPublic = id(431);
const ssmPrivate = id(432);
const ssmRegOpen = id(433);
const ssmFriendly = id(434);
const ssmTennis = id(435);
const SSMS = [ssmPublic, ssmPrivate, ssmRegOpen, ssmFriendly, ssmTennis];

type Role = 'anon' | 'authenticated' | 'service_role' | 'postgres';
interface Persona { name: string; account: string | null; role: Role }
const user = (name: string, account: string): Persona => ({ name, account, role: 'authenticated' });
const guest: Persona = { name: 'guest', account: null, role: 'anon' };
const service: Persona = { name: 'service', account: null, role: 'service_role' };

let db: PGlite;
let droppedSportCheck: string[] = [];
let droppedReasonCheck: string[] = [];
let cricketBefore: Record<string, string[]> = {};
let cricketRowsBefore: unknown[] = [];

/** Runs one statement as a persona inside its own transaction (SET LOCAL role and JWT subject). */
async function as<T extends Record<string, unknown>>(persona: Persona, sql: string, params: unknown[] = []): Promise<T[]> {
  return db.transaction(async tx => {
    await tx.exec(`set local role ${persona.role}`);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [persona.account ?? '']);
    return (await tx.query<T>(sql, params)).rows;
  });
}

const visibleStreamIds = async (persona: Persona) =>
  (await as<{ id: string }>(persona, 'select id from public.match_streams order by id')).map(row => row.id);

const checkConstraints = async (table: string, column: string) =>
  (await db.query<{ conname: string }>(`select c.conname from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
    where c.conrelid = $1::regclass and c.contype = 'c' and a.attname = $2 order by c.conname`, [table, column])).rows.map(row => row.conname);

let streamCounter = 0;
async function addSportStream(ssmId: string, visibility: 'PUBLIC' | 'TOURNAMENT', overrides: { sport?: string; status?: string } = {}) {
  streamCounter += 1;
  const streamId = id(900 + streamCounter);
  await as(service, `insert into public.match_streams(id, sport_scoring_match_id, sport, status, visibility, created_by, provider_input_id, started_at)
    values ($1, $2, $3, $4, $5, $6, $7, now())`,
  [streamId, ssmId, overrides.sport ?? 'BADMINTON', overrides.status ?? 'LIVE', visibility, compOwner, `input${streamId.slice(-8)}`]);
  return streamId;
}

const CRICKET_PERSONAS = [guest, user('cricketOwner', cricketOwner), user('cricketScorer', cricketScorer), user('cricketStranger', cricketStranger)];

describe('racquet-sport streaming migration (all migrations on PGlite)', () => {
  beforeAll(async () => {
    db = new PGlite({ extensions: { pg_trgm } });
    await db.exec(SUPABASE_STUBS);
    const files = readdirSync(MIGRATIONS_DIR).filter(file => file.endsWith('.sql')).sort();
    const index = files.indexOf(RACQUET);
    expect(index).toBeGreaterThan(0);
    for (const file of files.slice(0, index)) await db.exec(readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8'));

    // Production-like cricket data before this migration.
    await db.exec(`
      insert into auth.users(id) values ${ACCOUNTS.map(account => `('${account}')`).join(', ')};
      insert into public.profiles(id, display_name) values ${ACCOUNTS.map((account, i) => `('${account}', 'Person ${i + 1}')`).join(', ')};
      insert into public.tournaments(id, name, format, start_date, created_by, visibility, guest_viewing)
        values ('${tournament}', 'Cup', 'T20', '2026-12-01', '${cricketOwner}', 'PUBLIC', true);
      insert into public.tournament_members(tournament_id, account_id, role, status) values ('${tournament}', '${cricketScorer}', 'SCORER', 'ACTIVE');
      insert into public.teams(id, tournament_id, name, short_name, color_hex) values
        ('${teamA}', '${tournament}', 'Alpha', 'ALP', '#112233'), ('${teamB}', '${tournament}', 'Beta', 'BET', '#445566');
      insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by) values
        ('${cricketPublic}', '${tournament}', '${teamA}', '${teamB}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${cricketOwner}'),
        ('${cricketPrivate}', '${tournament}', '${teamA}', '${teamB}', 'T20', 'PRIVATE', 'IN_PROGRESS', '${cricketOwner}'),
        ('${cricketFriendly}', null, '${teamA}', '${teamB}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${cricketScorer}');
      insert into public.match_streams(id, match_id, status, visibility, provider_input_id, started_at, ended_at, created_by) values
        ('${cricketStreamPublic}', '${cricketPublic}', 'LIVE', 'PUBLIC', 'inputaaaa0001', now(), null, '${cricketScorer}'),
        ('${cricketStreamTournament}', '${cricketPrivate}', 'LIVE', 'TOURNAMENT', 'inputaaaa0002', now(), null, '${cricketScorer}'),
        ('${cricketStreamFollowers}', '${cricketFriendly}', 'CREATED', 'FOLLOWERS', null, null, null, '${cricketScorer}'),
        ('${cricketStreamEnded}', '${cricketPublic}', 'ENDED', 'PUBLIC', 'inputaaaa0004', now() - interval '2 hours', now() - interval '1 hour', '${cricketScorer}');`);
    droppedSportCheck = await checkConstraints('public.match_streams', 'sport');
    droppedReasonCheck = await checkConstraints('public.stream_reports', 'reason');
    for (const persona of CRICKET_PERSONAS) cricketBefore[persona.name] = await visibleStreamIds(persona);
    cricketRowsBefore = (await db.query('select * from public.match_streams order by id')).rows;

    for (const file of files.slice(index)) await db.exec(readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8'));

    // Sport data (triggers off: rows only).
    await db.exec(`
      set session_replication_role = replica;
      insert into public.sport_profiles(id, account_id, sport_id, display_name, status)
        select gen_random_uuid(), a.account, s.id, a.name, 'ACTIVE'
        from (values ('${entrant}'::uuid, 'Entrant'), ('${matchPlayer}'::uuid, 'Match Player'), ('${friendlyPlayer}'::uuid, 'Friendly Player'),
          ('${friendlyCreator}'::uuid, 'Friendly Creator')) a(account, name)
        cross join public.sports s where s.code = 'BADMINTON';
      insert into public.sport_competitions(id, sport_id, kind, name, visibility, lifecycle, owner_account_id)
        select c.id, s.id, 'TOURNAMENT', c.name, c.visibility::public.sport_resource_visibility, c.lifecycle::public.sport_competition_lifecycle, '${compOwner}'
        from (values ('${publicComp}'::uuid, 'Open', 'PUBLIC', 'LIVE'), ('${privateComp}'::uuid, 'Club night', 'PRIVATE', 'LIVE'),
          ('${regOpenComp}'::uuid, 'Next open', 'PUBLIC', 'REGISTRATION_OPEN')) c(id, name, visibility, lifecycle)
        cross join public.sports s where s.code = 'BADMINTON';
      insert into public.sport_competition_access(competition_id, account_id, role, status, granted_by, accepted_at) values
        ('${publicComp}', '${coOrganiser}', 'ORGANIZER', 'ACTIVE', '${compOwner}', now()),
        ('${privateComp}', '${coOrganiser}', 'ORGANIZER', 'ACTIVE', '${compOwner}', now());
      insert into public.sport_competition_entries(id, competition_id, entry_kind) values
        ('${entryA}', '${publicComp}', 'PLAYER'), ('${entryB}', '${publicComp}', 'PLAYER'),
        ('${privEntryA}', '${privateComp}', 'PLAYER'), ('${privEntryB}', '${privateComp}', 'PLAYER'),
        ('${regEntryA}', '${regOpenComp}', 'PLAYER'), ('${regEntryB}', '${regOpenComp}', 'PLAYER');
      insert into public.sport_league_players(entry_id, competition_id, division_key, sport_profile_id, display_name_snapshot)
        select e.entry, e.competition, 'OPEN', p.id, 'Entrant'
        from (values ('${entryA}'::uuid, '${publicComp}'::uuid), ('${privEntryA}'::uuid, '${privateComp}'::uuid)) e(entry, competition)
        cross join public.sport_profiles p where p.account_id = '${entrant}';
      insert into public.sport_fixtures(id, competition_id, entrant_a_id, entrant_b_id, display_order, idempotency_key, created_by) values
        ('${fxPublic}', '${publicComp}', '${entryA}', '${entryB}', 0, 'fixture-public-1', '${compOwner}'),
        ('${fxPrivate}', '${privateComp}', '${privEntryA}', '${privEntryB}', 0, 'fixture-private-1', '${compOwner}'),
        ('${fxRegOpen}', '${regOpenComp}', '${regEntryA}', '${regEntryB}', 0, 'fixture-regopen-1', '${compOwner}');
      insert into public.sport_fixture_officials(fixture_id, competition_id, account_id, display_name_snapshot, role, assigned_by) values
        ('${fxPublic}', '${publicComp}', '${official}', 'Official', 'REFEREE', '${compOwner}'),
        ('${fxPrivate}', '${privateComp}', '${official}', 'Official', 'SCOREKEEPER', '${compOwner}');
      insert into public.sport_scoring_matches(id, sport_id, competition_id, fixture_id, match_format, side_a_players, side_b_players, status, created_by)
        select m.id, s.id, m.competition, m.fixture, 'SINGLES', '["a"]', '["b"]', 'LIVE', m.creator
        from (values
          ('${ssmPublic}'::uuid, 'BADMINTON', '${publicComp}'::uuid, '${fxPublic}'::uuid, '${compOwner}'::uuid),
          ('${ssmPrivate}'::uuid, 'BADMINTON', '${privateComp}'::uuid, '${fxPrivate}'::uuid, '${compOwner}'::uuid),
          ('${ssmRegOpen}'::uuid, 'BADMINTON', '${regOpenComp}'::uuid, '${fxRegOpen}'::uuid, '${compOwner}'::uuid),
          ('${ssmFriendly}'::uuid, 'BADMINTON', null, null, '${friendlyCreator}'::uuid),
          ('${ssmTennis}'::uuid, 'TENNIS', null, null, '${friendlyCreator}'::uuid)) m(id, code, competition, fixture, creator)
        join public.sports s on s.code = m.code;
      insert into public.sport_scoring_match_players(scoring_match_id, side, player_order, sport_profile_id, account_id, display_name_snapshot)
        select m.ssm, m.side, 0, p.id, p.account_id, p.display_name
        from (values ('${ssmPublic}'::uuid, 0, '${matchPlayer}'::uuid), ('${ssmPublic}'::uuid, 1, '${entrant}'::uuid),
          ('${ssmFriendly}'::uuid, 0, '${friendlyCreator}'::uuid), ('${ssmFriendly}'::uuid, 1, '${friendlyPlayer}'::uuid)) m(ssm, side, account)
        join public.sport_profiles p on p.account_id = m.account;
      set session_replication_role = origin;`);
  }, 180_000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    await db.exec(`delete from public.stream_reports; delete from app_private.stream_allowances;
      delete from public.match_streams where sport_scoring_match_id is not null;`);
  });

  describe('schema', () => {
    it('found the generated check constraints by column and replaced them', async () => {
      // Reported to the lead: the names pg_constraint held before this migration.
      expect(droppedSportCheck).toEqual(['match_streams_sport_check']);
      expect(droppedReasonCheck).toEqual(['stream_reports_reason_check']);
      expect(await checkConstraints('public.match_streams', 'sport'))
        .toEqual(['match_streams_racquet_no_followers', 'match_streams_sport_matches_link']);
      expect(await checkConstraints('public.stream_reports', 'reason')).toEqual(['stream_reports_reason_allowed']);
      const sql = readFileSync(resolve(MIGRATIONS_DIR, RACQUET), 'utf8');
      expect(sql).not.toMatch(/drop constraint (if exists )?match_streams_sport_check|drop constraint (if exists )?stream_reports_reason_check/);
    });

    it('leaves existing cricket rows and their audience untouched', async () => {
      // Columns added by later migrations (e.g. the YouTube fields) are not part of the comparison.
      const columnsBefore = Object.keys((cricketRowsBefore[0] ?? {}) as Record<string, unknown>);
      expect((await db.query('select * from public.match_streams order by id')).rows.map(row => {
        const { sport_scoring_match_id: link, ...rest } = row as Record<string, unknown>;
        expect(link).toBeNull();
        return Object.fromEntries(columnsBefore.map(column => [column, rest[column]]));
      })).toEqual(cricketRowsBefore);
      for (const persona of CRICKET_PERSONAS) expect(await visibleStreamIds(persona)).toEqual(cricketBefore[persona.name]);
      // Sanity: the cricket matrix is not trivially empty or full.
      expect(cricketBefore.guest).toEqual([cricketStreamPublic, cricketStreamEnded]);
      expect(cricketBefore.cricketStranger).toEqual([cricketStreamPublic, cricketStreamEnded]);
      expect(cricketBefore.cricketScorer).toEqual(CRICKET_STREAMS);
    });

    it('still accepts cricket inserts from functions that send no sport (defaults to CRICKET)', async () => {
      const extra = id(207);
      await db.query(`insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by)
        values ($1, $2, $3, $4, 'T20', 'PUBLIC', 'IN_PROGRESS', $5)`, [extra, tournament, teamA, teamB, cricketScorer]);
      try {
        const [row] = await as<{ sport: string; billing_owner_id: string; sport_scoring_match_id: string | null }>(service,
          `insert into public.match_streams(match_id, visibility, created_by) values ($1, 'PUBLIC', $2)
           returning sport, billing_owner_id, sport_scoring_match_id`, [extra, cricketScorer]);
        expect(row).toEqual({ sport: 'CRICKET', billing_owner_id: cricketOwner, sport_scoring_match_id: null });
      } finally {
        await db.query('delete from public.matches where id = $1', [extra]);
      }
    });

    it('requires exactly one match link', async () => {
      await expect(db.query(`insert into public.match_streams(match_id, sport_scoring_match_id, sport, visibility) values ($1, $2, 'BADMINTON', 'PUBLIC')`,
        [cricketPublic, ssmPublic])).rejects.toThrow(/match_streams_one_match_link/);
      await expect(db.query(`insert into public.match_streams(sport, visibility) values ('BADMINTON', 'PUBLIC')`))
        .rejects.toThrow(/match_streams_one_match_link/);
    });

    it('refuses a sport that does not fit the link or the match', async () => {
      // The insert trigger (before row) or the check constraint, whichever fires first.
      const WRONG_SPORT = /match_streams_sport_matches_link|does not match the sport match/;
      await expect(addSportStream(ssmPublic, 'PUBLIC', { sport: 'TENNIS' })).rejects.toThrow(/does not match the sport match/);
      await expect(addSportStream(ssmPublic, 'PUBLIC', { sport: 'CRICKET' })).rejects.toThrow(WRONG_SPORT);
      await expect(addSportStream(ssmPublic, 'PUBLIC', { sport: 'FOOTBALL' })).rejects.toThrow(WRONG_SPORT);
      await expect(db.query(`insert into public.match_streams(match_id, sport, visibility) values ($1, 'BADMINTON', 'PUBLIC')`, [cricketPrivate]))
        .rejects.toThrow(/match_streams_sport_matches_link/);
      // The database accepts every StreamSport; stream-create decides which may go live.
      await addSportStream(ssmTennis, 'TOURNAMENT', { sport: 'TENNIS' });
      // The sport cannot be changed afterwards either.
      const streamId = await addSportStream(ssmPublic, 'PUBLIC');
      await expect(db.query(`update public.match_streams set sport = 'PADEL' where id = $1`, [streamId])).rejects.toThrow(/does not match the sport match/);
    });

    it('refuses FOLLOWERS for racquet sports', async () => {
      await expect(db.query(`insert into public.match_streams(sport_scoring_match_id, sport, visibility) values ($1, 'BADMINTON', 'FOLLOWERS')`, [ssmPublic]))
        .rejects.toThrow(/match_streams_racquet_no_followers/);
    });

    it('allows one active or blocked stream per sport match', async () => {
      const first = await addSportStream(ssmPublic, 'PUBLIC', { status: 'CREATED' });
      await expect(addSportStream(ssmPublic, 'TOURNAMENT')).rejects.toMatchObject({ code: '23505' });
      // A different sport match is independent.
      await addSportStream(ssmPrivate, 'TOURNAMENT');
      await db.query(`update public.match_streams set status = 'ENDED', ended_at = now(), end_reason = 'ADMIN' where id = $1`, [first]);
      await expect(addSportStream(ssmPublic, 'PUBLIC')).rejects.toMatchObject({ code: '23505' });
      await db.query('update public.match_streams set moderation_cleared_at = now() where id = $1', [first]);
      await addSportStream(ssmPublic, 'PUBLIC');
    });

    it('lets clients select sport_scoring_match_id with the contract columns', async () => {
      await addSportStream(ssmPublic, 'PUBLIC');
      for (const persona of [guest, user('stranger', stranger)]) {
        const rows = await as<{ sport_scoring_match_id: string; match_id: string | null }>(persona,
          `select ${MATCH_STREAM_COLUMNS} from public.match_streams where sport_scoring_match_id = $1`, [ssmPublic]);
        expect(rows).toEqual([expect.objectContaining({ sport_scoring_match_id: ssmPublic, match_id: null, sport: 'BADMINTON' })]);
      }
      await expect(as(guest, 'select billing_owner_id from public.match_streams')).rejects.toThrow(/permission denied/);
    });

    it('cascades when the sport match is deleted', async () => {
      const throwaway = id(436);
      await db.exec(`set session_replication_role = replica;
        insert into public.sport_scoring_matches(id, sport_id, match_format, side_a_players, side_b_players, status, created_by)
          select '${throwaway}', s.id, 'SINGLES', '["a"]', '["b"]', 'LIVE', '${friendlyCreator}' from public.sports s where s.code = 'BADMINTON';
        set session_replication_role = origin;`);
      const streamId = await addSportStream(throwaway, 'TOURNAMENT');
      await db.query('delete from public.sport_scoring_matches where id = $1', [throwaway]);
      expect((await db.query('select 1 from public.match_streams where id = $1', [streamId])).rows).toEqual([]);
    });
  });

  describe('who may stream', () => {
    const canStream = async (persona: Persona, ssmId: string) =>
      (await as<{ allowed: boolean }>(persona, 'select public.can_stream_sport_match($1) as allowed', [ssmId]))[0].allowed;

    it('mirrors who may score: managers, fixture officials, friendly creator', async () => {
      expect(await canStream(user('owner', compOwner), ssmPublic)).toBe(true);
      expect(await canStream(user('coOrganiser', coOrganiser), ssmPrivate)).toBe(true);
      expect(await canStream(user('official', official), ssmPublic)).toBe(true);
      expect(await canStream(user('friendlyCreator', friendlyCreator), ssmFriendly)).toBe(true);
      for (const persona of [user('entrant', entrant), user('matchPlayer', matchPlayer), user('stranger', stranger)]) {
        expect(await canStream(persona, ssmPublic)).toBe(false);
      }
      expect(await canStream(user('friendlyPlayer', friendlyPlayer), ssmFriendly)).toBe(false);
      expect(await canStream(user('official', official), ssmFriendly)).toBe(false);
      expect(await canStream(user('owner', compOwner), id(999))).toBe(false);
    });

    it('is not callable by guests', async () => {
      await expect(as(guest, 'select public.can_stream_sport_match($1)', [ssmPublic])).rejects.toThrow(/permission denied/);
    });
  });

  describe('who may watch', () => {
    const sees = async (persona: Persona, streamId: string) =>
      (await as(persona, 'select id from public.match_streams where id = $1', [streamId])).length === 1;
    const audience = async (streamId: string, personas: Persona[]) => {
      const result: string[] = [];
      for (const persona of personas) if (await sees(persona, streamId)) result.push(persona.name);
      return result;
    };
    const everyone = [guest, user('stranger', stranger), user('owner', compOwner), user('coOrganiser', coOrganiser), user('official', official),
      user('entrant', entrant), user('matchPlayer', matchPlayer), user('friendlyCreator', friendlyCreator), user('friendlyPlayer', friendlyPlayer)];

    it('PUBLIC stream of a PUBLIC live competition: everyone, guests included', async () => {
      const streamId = await addSportStream(ssmPublic, 'PUBLIC');
      expect(await audience(streamId, everyone)).toEqual(everyone.map(persona => persona.name));
    });

    it('TOURNAMENT stream of a competition match: insiders and the match players only', async () => {
      const streamId = await addSportStream(ssmPublic, 'TOURNAMENT');
      expect(await audience(streamId, everyone)).toEqual(['owner', 'coOrganiser', 'official', 'entrant', 'matchPlayer']);
    });

    it('PUBLIC stream of a PRIVATE competition: never guests or strangers', async () => {
      const streamId = await addSportStream(ssmPrivate, 'PUBLIC');
      expect(await audience(streamId, everyone)).toEqual(['owner', 'coOrganiser', 'official', 'entrant']);
    });

    it('PUBLIC stream of a PUBLIC competition not yet published: signed-in readers, not guests', async () => {
      const streamId = await addSportStream(ssmRegOpen, 'PUBLIC');
      const result = await audience(streamId, everyone);
      expect(result).not.toContain('guest');
      expect(result).toContain('stranger');
    });

    it('friendly: creator and players only, never guests, whatever the visibility', async () => {
      const tournamentStream = await addSportStream(ssmFriendly, 'TOURNAMENT');
      expect(await audience(tournamentStream, everyone)).toEqual(['friendlyCreator', 'friendlyPlayer']);
      await db.query(`update public.match_streams set status = 'ENDED', ended_at = now() where id = $1`, [tournamentStream]);
      // stream-create refuses PUBLIC friendlies; the read rule still keeps them private.
      const publicStream = await addSportStream(ssmFriendly, 'PUBLIC');
      expect(await audience(publicStream, everyone)).toEqual(['friendlyCreator', 'friendlyPlayer']);
    });

    it('returns false for FOLLOWERS and unknown matches', async () => {
      // Clients reach this only through the read policy (no USAGE on app_private); call it as the owner with a JWT subject.
      const call = 'select app_private.can_view_sport_match_stream($1, $2) as visible';
      const ownerJwt: Persona = { name: 'owner-db', account: compOwner, role: 'postgres' };
      expect((await as<{ visible: boolean }>(ownerJwt, call, [ssmPublic, 'TOURNAMENT']))[0].visible).toBe(true);
      expect((await as<{ visible: boolean }>(ownerJwt, call, [ssmPublic, 'FOLLOWERS']))[0].visible).toBe(false);
      expect((await as<{ visible: boolean }>({ ...ownerJwt, account: null }, call, [id(999), 'PUBLIC']))[0].visible).toBe(false);
    });
  });

  describe('billing owner', () => {
    it('uses the competition owner, or the friendly creator, never the writer value', async () => {
      const comp = await addSportStream(ssmPrivate, 'TOURNAMENT');
      const friendly = await addSportStream(ssmFriendly, 'TOURNAMENT');
      const forced = (await as<{ billing_owner_id: string }>(service, `insert into public.match_streams(sport_scoring_match_id, sport, visibility, billing_owner_id)
        values ($1, 'BADMINTON', 'PUBLIC', $2) returning billing_owner_id`, [ssmPublic, stranger]))[0];
      const owners = (await db.query<{ id: string; billing_owner_id: string }>('select id, billing_owner_id from public.match_streams where id = any($1)', [[comp, friendly]])).rows;
      expect(Object.fromEntries(owners.map(row => [row.id, row.billing_owner_id]))).toEqual({ [comp]: compOwner, [friendly]: friendlyCreator });
      expect(forced.billing_owner_id).toBe(compOwner);
    });

    it('offers a service-role-only RPC for stream-create', async () => {
      const rpc = 'select public.get_stream_billing_owner_for_sport($1) as owner';
      expect((await as<{ owner: string }>(service, rpc, [ssmPublic]))[0].owner).toBe(compOwner);
      expect((await as<{ owner: string }>(service, rpc, [ssmFriendly]))[0].owner).toBe(friendlyCreator);
      expect((await as<{ owner: string | null }>(service, rpc, [id(999)]))[0].owner).toBeNull();
      for (const persona of [guest, user('owner', compOwner)]) {
        await expect(as(persona, rpc, [ssmPublic])).rejects.toThrow(/permission denied/);
      }
    });

    it('shares one monthly allowance per account across sports', async () => {
      await db.query(`insert into public.match_streams(id, match_id, status, visibility, started_at, ended_at)
        values ($1, $2, 'ENDED', 'PUBLIC', now() - interval '50 minutes', now() - interval '30 minutes')`, [id(990), cricketFriendly]);
      await db.exec(`update public.sport_scoring_matches set created_by = '${cricketScorer}' where id = '${ssmFriendly}'`);
      try {
        await db.query(`insert into public.match_streams(sport_scoring_match_id, sport, status, visibility, started_at)
          values ($1, 'BADMINTON', 'LIVE', 'TOURNAMENT', now() - interval '10 minutes')`, [ssmFriendly]);
        const used = Number((await db.query<{ used: string }>('select app_private.stream_minutes_used($1) as used', [cricketScorer])).rows[0].used);
        expect(used).toBeGreaterThanOrEqual(30);
        expect(used).toBeLessThan(31);
      } finally {
        await db.query('delete from public.match_streams where id = $1', [id(990)]);
        await db.exec(`update public.sport_scoring_matches set created_by = '${friendlyCreator}' where id = '${ssmFriendly}'`);
      }
    });
  });

  describe('reports', () => {
    const report = (persona: Persona, streamId: string, reason: string) => as(persona,
      `with pgrst_source as (insert into public.stream_reports(stream_id, reason, details)
         select s.stream_id, s.reason, s.details from json_to_record($1::json) as s(stream_id uuid, reason text, details text)
         on conflict (stream_id, reporter_id) do nothing returning 1)
       select count(*) from pgrst_source`, [JSON.stringify({ stream_id: streamId, reason, details: null })]);

    it('accepts NOT_THIS_MATCH from a viewer of a sport stream and keeps NOT_CRICKET valid', async () => {
      const streamId = await addSportStream(ssmPublic, 'PUBLIC');
      await report(user('stranger', stranger), streamId, 'NOT_THIS_MATCH');
      await report(user('entrant', entrant), streamId, 'NOT_CRICKET');
      await report(user('cricketStranger', cricketStranger), cricketStreamPublic, 'NOT_THIS_MATCH');
      expect((await db.query('select count(*)::int as n from public.stream_reports')).rows[0]).toEqual({ n: 3 });
      await expect(report(user('official', official), streamId, 'BORING')).rejects.toThrow(/stream_reports_reason_allowed/);
    });

    it('refuses reports from people who cannot see the stream', async () => {
      const streamId = await addSportStream(ssmFriendly, 'TOURNAMENT');
      await expect(report(user('stranger', stranger), streamId, 'NOT_THIS_MATCH')).rejects.toThrow(/row-level security/);
      await report(user('friendlyPlayer', friendlyPlayer), streamId, 'PRIVACY');
      // Cricket rule unchanged: the cricket stranger cannot see the TOURNAMENT stream.
      await expect(report(user('cricketStranger', cricketStranger), cricketStreamTournament, 'OTHER')).rejects.toThrow(/row-level security/);
    });
  });

  describe('ops view', () => {
    it('lists active cricket and sport streams with the sport match label', async () => {
      const streamId = await addSportStream(ssmPublic, 'PUBLIC');
      const rows = (await as<{ stream_id: string; match_id: string | null; sport: string; sport_scoring_match_id: string | null;
        sport_match_label: string | null; match_status: string; sport_competition_id: string | null; billing_owner_id: string }>(service,
        'select stream_id, match_id, sport, sport_scoring_match_id, sport_match_label, match_status, sport_competition_id, billing_owner_id from app_private.stream_ops order by stream_id'))
        .filter(row => [cricketStreamPublic, streamId].includes(row.stream_id));
      expect(rows).toEqual([
        { stream_id: cricketStreamPublic, match_id: cricketPublic, sport: 'CRICKET', sport_scoring_match_id: null, sport_match_label: null,
          match_status: 'IN_PROGRESS', sport_competition_id: null, billing_owner_id: cricketOwner },
        { stream_id: streamId, match_id: null, sport: 'BADMINTON', sport_scoring_match_id: ssmPublic, sport_match_label: 'Match Player vs Entrant',
          match_status: 'LIVE', sport_competition_id: publicComp, billing_owner_id: compOwner },
      ]);
      await expect(as(user('owner', compOwner), 'select * from app_private.stream_ops')).rejects.toThrow(/permission denied/);
    });

    it('keeps the stage 1 columns first, in order', async () => {
      const columns = (await db.query<{ column_name: string }>(`select column_name from information_schema.columns
        where table_schema = 'app_private' and table_name = 'stream_ops' order by ordinal_position`)).rows.map(row => row.column_name);
      expect(columns).toEqual(['stream_id', 'match_id', 'tournament_id', 'match_status', 'status', 'visibility', 'created_by', 'billing_owner_id',
        'created_at', 'started_at', 'minutes_live', 'owner_minutes_used', 'owner_allowance_minutes', 'open_reports', 'last_error_code', 'last_error_at',
        'sport', 'sport_scoring_match_id', 'sport_competition_id', 'sport_match_label']);
    });
  });

  it('seeded the sport matches it relies on', async () => {
    expect((await db.query('select count(*)::int as n from public.sport_scoring_matches where id = any($1)', [SSMS])).rows[0]).toEqual({ n: SSMS.length });
  });
});
