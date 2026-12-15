import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { LIVE_MATCHES_TOPIC, MATCH_FEED_EVENTS, matchFeedTopic } from '../live/matchFeedContract';
import { STREAM_LIMITS } from './contract';

/**
 * Applies every migration in supabase/migrations on PGlite with minimal
 * Supabase stand-ins (auth, storage, roles, default grants) and a stub
 * `realtime` schema (messages table + send() that records calls). A real
 * Realtime server is NOT exercised: the stub only proves which messages the
 * triggers insert and what the realtime.messages policies allow, emulating
 * Realtime's authorization probe (insert as admin, then select as the user
 * with realtime.topic set; sends are inserts as the user).
 */

const MIGRATIONS_DIR = resolve(__dirname, '../../supabase/migrations');
const STAGE1 = '20261215090000_streaming_scale_stage1.sql';
const stage1Sql = readFileSync(resolve(MIGRATIONS_DIR, STAGE1), 'utf8');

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
  -- Supabase grants every new public table/function/sequence to the API roles by default.
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  create publication supabase_realtime;
  create function public.rls_auto_enable() returns void language sql as 'select';
`;

const REALTIME_STUB = `
  create schema realtime;
  create table realtime.messages(seq bigserial, id uuid primary key default gen_random_uuid(), topic text not null,
    extension text not null, payload jsonb, event text, private boolean default false, inserted_at timestamptz not null default now());
  alter table realtime.messages enable row level security;
  grant usage on schema realtime to anon, authenticated;
  grant select, insert on realtime.messages to anon, authenticated;
  grant usage on sequence realtime.messages_seq_seq to anon, authenticated;
  create function realtime.topic() returns text language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
  create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
  language plpgsql as $$
  begin
    if current_setting('test.realtime_fail', true) = 'on' then raise exception 'realtime unavailable'; end if;
    insert into realtime.messages(topic, extension, payload, event, private) values (topic, 'broadcast', payload, event, private);
  end $$;
`;

const owner = '00000000-0000-4000-8000-000000000001';
const organiser = '00000000-0000-4000-8000-000000000002';
const member = '00000000-0000-4000-8000-000000000003';
const stranger = '00000000-0000-4000-8000-000000000004';
const friendlyCreator = '00000000-0000-4000-8000-000000000005';
const admin = '00000000-0000-4000-8000-000000000006';
const tournament = '00000000-0000-4000-8000-000000000010';
const teamA = '00000000-0000-4000-8000-000000000011';
const teamB = '00000000-0000-4000-8000-000000000012';
const publicMatch = '00000000-0000-4000-8000-000000000020';
const privateMatch = '00000000-0000-4000-8000-000000000021';
const friendly = '00000000-0000-4000-8000-000000000022';
const legacyEnded = '00000000-0000-4000-8000-000000000030';
const legacyFailed = '00000000-0000-4000-8000-000000000031';
const legacyLive = '00000000-0000-4000-8000-000000000032';
const stream = '00000000-0000-4000-8000-000000000040';

type Role = 'anon' | 'authenticated' | 'service_role';
type Persona = { name: string; account: string | null; role: Role };
const anonGuest: Persona = { name: 'anon', account: null, role: 'anon' };
const strangerUser: Persona = { name: 'stranger', account: stranger, role: 'authenticated' };
const memberUser: Persona = { name: 'member', account: member, role: 'authenticated' };
const organiserUser: Persona = { name: 'organiser', account: organiser, role: 'authenticated' };
const PERSONAS = [anonGuest, strangerUser, memberUser, organiserUser];

let db: PGlite;

const migrationFiles = () => readdirSync(MIGRATIONS_DIR).filter(file => file.endsWith('.sql')).sort();

async function applyMigrations(target: PGlite, files: string[]) {
  for (const file of files) await target.exec(readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8'));
}

async function as<T>(persona: Persona, run: () => Promise<T>, topic?: string): Promise<T> {
  await db.exec(`set role ${persona.role}`);
  try {
    await db.query("select set_config('request.jwt.claim.sub', $1, false), set_config('realtime.topic', $2, false)",
      [persona.account ?? '', topic ?? '']);
    return await run();
  } finally {
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', '', false), set_config('realtime.topic', '', false)");
  }
}

/** Realtime's join check: probe row inserted as admin, read back as the user with realtime.topic set. */
async function canJoin(persona: Persona, topic: string) {
  const probe = (await db.query<{ id: string }>("insert into realtime.messages(topic, extension) values ($1, 'broadcast') returning id", [topic])).rows[0].id;
  try {
    return await as(persona, async () => (await db.query('select id from realtime.messages where id = $1', [probe])).rows.length === 1, topic);
  } finally {
    await db.query('delete from realtime.messages where id = $1', [probe]);
  }
}

/** Realtime's send check: an insert as the user. */
async function canSend(persona: Persona, topic: string) {
  try {
    await as(persona, () => db.query("insert into realtime.messages(topic, extension, event, payload) values ($1, 'broadcast', 'event', '{}')", [topic]), topic);
    await db.query('delete from realtime.messages where topic = $1', [topic]);
    return true;
  } catch (error) {
    if (/row-level security|permission denied/.test(String(error))) return false;
    throw error;
  }
}

const canReadEvents = (persona: Persona, matchId: string) =>
  as(persona, async () => (await db.query('select id from public.match_events where match_id = $1', [matchId])).rows.length > 0);

async function messages() {
  return (await db.query<{ topic: string; event: string; payload: Record<string, unknown>; private: boolean }>(
    "select topic, event, payload, private from realtime.messages where event is not null order by seq")).rows;
}

let eventCounter = 0;
async function recordEvent(matchId: string, sequence: number) {
  eventCounter += 1;
  return (await db.query<{ id: string }>(`insert into public.match_events(match_id, client_event_id, sequence, kind, payload)
    values ($1, $2, $3, 'BALL_RECORDED', '{"runs": 4}') returning id`, [matchId, `client-${eventCounter}`, sequence])).rows[0].id;
}

async function addStream(id: string, matchId: string, visibility: string, status = 'LIVE', startedAt: string | null = null, endedAt: string | null = null) {
  await db.query(`insert into public.match_streams(id, match_id, status, visibility, provider_input_id, started_at, ended_at, created_by)
    values ($1, $2, $3, $4, $5, $6, $7, $8)`, [id, matchId, status, visibility, `input${id.slice(-8)}`, startedAt, endedAt, owner]);
}

describe('streaming scale stage 1 migration (all migrations on PGlite)', () => {
  beforeAll(async () => {
    db = new PGlite({ extensions: { pg_trgm } });
    await db.exec(SUPABASE_STUBS + REALTIME_STUB);
    const files = migrationFiles();
    // Everything before stage 1, then the pre-stage-1 data, then stage 1 and any later migrations.
    const stageIndex = files.indexOf(STAGE1);
    expect(stageIndex).toBeGreaterThan(0);
    await applyMigrations(db, files.slice(0, stageIndex));
    // Data that exists before stage 1 (to check the backfill).
    await db.exec(`
      insert into auth.users(id) values ('${owner}'), ('${organiser}'), ('${member}'), ('${stranger}'), ('${friendlyCreator}'), ('${admin}');
      insert into public.profiles(id, display_name) values ('${owner}', 'Owner'), ('${organiser}', 'Organiser'), ('${member}', 'Member'),
        ('${stranger}', 'Stranger'), ('${friendlyCreator}', 'Friendly'), ('${admin}', 'Admin');
      insert into public.tournaments(id, name, format, start_date, created_by, visibility)
        values ('${tournament}', 'Cup', 'T20', '2026-12-01', '${owner}', 'PUBLIC');
      insert into public.tournament_members(tournament_id, account_id, role, status) values
        ('${tournament}', '${organiser}', 'ADMIN', 'ACTIVE'),
        ('${tournament}', '${member}', 'SCORER', 'ACTIVE');
      insert into public.teams(id, tournament_id, name, short_name, color_hex) values
        ('${teamA}', '${tournament}', 'Alpha', 'ALP', '#112233'), ('${teamB}', '${tournament}', 'Beta', 'BET', '#445566');
      insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by) values
        ('${publicMatch}', '${tournament}', '${teamA}', '${teamB}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${organiser}'),
        ('${privateMatch}', '${tournament}', '${teamA}', '${teamB}', 'T20', 'PRIVATE', 'IN_PROGRESS', '${organiser}'),
        ('${friendly}', null, '${teamA}', '${teamB}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${friendlyCreator}');
      insert into public.match_streams(id, match_id, status, visibility, ended_at) values
        ('${legacyEnded}', '${publicMatch}', 'ENDED', 'PUBLIC', now()),
        ('${legacyFailed}', '${privateMatch}', 'FAILED', 'TOURNAMENT', now()),
        ('${legacyLive}', '${friendly}', 'LIVE', 'PUBLIC', null);`);
    await db.exec(stage1Sql);
    await applyMigrations(db, files.slice(stageIndex + 1));
  }, 180_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec(`delete from public.stream_reports; delete from app_private.platform_admins; delete from app_private.stream_allowances;
      delete from public.match_streams where id not in ('${legacyEnded}', '${legacyFailed}', '${legacyLive}');
      delete from public.match_events; delete from public.match_snapshots; delete from realtime.messages;
      update public.matches set status = 'IN_PROGRESS';
      delete from realtime.messages;`);
  });

  describe('match_streams additions', () => {
    it('backfills billing owners and end reasons of existing rows', async () => {
      const rows = (await db.query<{ id: string; billing_owner_id: string; end_reason: string | null }>(
        'select id, billing_owner_id, end_reason from public.match_streams order by id')).rows;
      expect(rows).toEqual([
        { id: legacyEnded, billing_owner_id: owner, end_reason: 'USER' },
        { id: legacyFailed, billing_owner_id: owner, end_reason: 'PROVIDER' },
        { id: legacyLive, billing_owner_id: friendlyCreator, end_reason: null },
      ]);
    });

    it('lets the service role create and end streams with a billing owner derived from the match', async () => {
      await as({ name: 'backend', account: null, role: 'service_role' }, async () => {
        const inserted = await db.query(`insert into public.match_streams(id, match_id, visibility, billing_owner_id)
          values ($1, $2, 'PUBLIC', $3) returning billing_owner_id`, [stream, privateMatch, stranger]);
        expect(inserted.rows).toEqual([{ billing_owner_id: owner }]);
        const ended = await db.query(`update public.match_streams set status = 'ENDED', ended_at = now()
          where id = $1 returning end_reason`, [stream]);
        expect(ended.rows).toEqual([{ end_reason: 'USER' }]);
      });
    });

    it('blocks another stream after an admin takedown until support clears it', async () => {
      await as({ name: 'backend', account: null, role: 'service_role' }, async () => {
        await addStream(stream, publicMatch, 'PUBLIC');
        await db.query(`update public.match_streams set status = 'ENDED', ended_at = now(), end_reason = 'ADMIN' where id = $1`, [stream]);
        const insert = () => db.query(`insert into public.match_streams(match_id, visibility) values ($1, 'PUBLIC') returning status`, [publicMatch]);
        await expect(insert()).rejects.toMatchObject({ code: '23505' });
        await db.query('update public.match_streams set moderation_cleared_at = now() where id = $1', [stream]);
        expect((await insert()).rows).toEqual([{ status: 'CREATED' }]);
      });
    });

    it('defaults and enforces end_reason with the contract values', async () => {
      await addStream(stream, publicMatch, 'PUBLIC');
      await db.query(`update public.match_streams set status = 'ENDED', ended_at = now() where id = $1`, [stream]);
      expect((await db.query('select end_reason from public.match_streams where id = $1', [stream])).rows[0]).toEqual({ end_reason: 'USER' });
      await expect(db.query(`update public.match_streams set end_reason = 'BORED' where id = $1`, [stream])).rejects.toThrow(/end_reason/);
      for (const reason of ['USER', 'ADMIN', 'ALLOWANCE', 'EXPIRED', 'PROVIDER']) {
        await db.query('update public.match_streams set end_reason = $2 where id = $1', [stream, reason]);
      }
    });

    it('lets clients select end_reason but not the server-only columns', async () => {
      await addStream(stream, publicMatch, 'PUBLIC');
      const columns = 'id, match_id, sport, status, visibility, playback_url, replay_url, started_at, ended_at, created_at, end_reason';
      for (const persona of [anonGuest, strangerUser]) {
        await as(persona, () => db.query(`select ${columns} from public.match_streams`));
      }
      for (const column of ['billing_owner_id', 'end_note', 'ended_by', 'moderation_cleared_at', 'last_error_code', 'last_error_at']) {
        await expect(as(strangerUser, () => db.query(`select ${column} from public.match_streams`))).rejects.toThrow(/permission denied/);
      }
    });
  });

  describe('minutes usage', () => {
    const used = async (account: string, at: string) =>
      Number((await db.query<{ used: string }>('select app_private.stream_minutes_used($1, $2) as used', [account, at])).rows[0].used);

    it('counts live minutes in the UTC calendar month, clipped at the month boundary', async () => {
      await db.exec(`update public.match_streams set started_at = null where id = '${legacyLive}'`);
      await addStream('00000000-0000-4000-8000-000000000041', publicMatch, 'PUBLIC', 'ENDED', '2026-11-30T23:30:00Z', '2026-12-01T00:45:00Z');
      await addStream('00000000-0000-4000-8000-000000000042', privateMatch, 'TOURNAMENT', 'ENDED', '2026-12-02T10:00:00Z', '2026-12-02T11:30:00Z');
      await addStream('00000000-0000-4000-8000-000000000043', friendly, 'PUBLIC', 'ENDED', '2026-12-03T10:00:00Z', '2026-12-03T12:00:00Z');
      expect(await used(owner, '2026-12-14T00:00:00Z')).toBe(45 + 90);
      expect(await used(owner, '2026-11-30T23:50:00Z')).toBe(20);
      expect(await used(owner, '2026-11-30T23:59:59Z')).toBeCloseTo(29.983, 2);
      expect(await used(owner, '2027-01-01T00:00:00Z')).toBe(0);
      expect(await used(friendlyCreator, '2026-12-14T00:00:00Z')).toBe(120);
      expect(await used(stranger, '2026-12-14T00:00:00Z')).toBe(0);
    });

    it('counts a running stream up to now and reports the allowance', async () => {
      await db.exec(`update public.match_streams set started_at = null where id = '${legacyLive}'`);
      await db.query(`insert into public.match_streams(id, match_id, status, visibility, started_at) values ($1, $2, 'LIVE', 'PUBLIC', now() - interval '30 minutes')`,
        [stream, publicMatch]);
      const usage = (await db.query<{ allowance_minutes: number; used_minutes: number; remaining_minutes: number; period_ends_at: Date }>(
        'select * from public.get_stream_usage($1)', [owner])).rows[0];
      expect(usage.allowance_minutes).toBe(STREAM_LIMITS.defaultMonthlyMinutes);
      expect(usage.used_minutes).toBeGreaterThanOrEqual(30);
      expect(usage.used_minutes).toBeLessThanOrEqual(31);
      expect(usage.remaining_minutes).toBe(usage.allowance_minutes - usage.used_minutes);
      expect(usage.period_ends_at.getUTCDate()).toBe(1);
      expect(usage.period_ends_at.getUTCHours()).toBe(0);
      expect(usage.period_ends_at.getTime()).toBeGreaterThan(Date.now());
      await db.query('insert into app_private.stream_allowances(account_id, monthly_minutes) values ($1, 20)', [owner]);
      expect((await db.query('select remaining_minutes from public.get_stream_usage($1)', [owner])).rows[0]).toEqual({ remaining_minutes: 0 });
    });

    it('lists active streams past allowance plus grace for the sweep', async () => {
      await db.exec(`update public.match_streams set started_at = null where id = '${legacyLive}'`);
      await db.query('insert into app_private.stream_allowances(account_id, monthly_minutes) values ($1, 30)', [owner]);
      await db.query(`insert into public.match_streams(id, match_id, status, visibility, started_at) values ($1, $2, 'LIVE', 'PUBLIC', now() - make_interval(mins => $3))`,
        [stream, publicMatch, 30 + STREAM_LIMITS.budgetGraceMinutes - 1]);
      expect((await db.query('select * from public.list_over_budget_streams(100)')).rows).toEqual([]);
      await db.query(`update public.match_streams set started_at = now() - make_interval(mins => $2) where id = $1`, [stream, 30 + STREAM_LIMITS.budgetGraceMinutes + 1]);
      expect((await db.query<{ list_over_budget_streams: string }>('select * from public.list_over_budget_streams(100)')).rows.map(row => row.list_over_budget_streams)).toEqual([stream]);
      expect(stage1Sql).toContain(`stream_allowance_minutes(s.billing_owner_id) + ${STREAM_LIMITS.budgetGraceMinutes}`);
      expect(stage1Sql).toContain(`p_account_id), ${STREAM_LIMITS.defaultMonthlyMinutes})`);
    });

    it('keeps the usage RPCs and allowance table away from clients', async () => {
      for (const persona of [anonGuest, strangerUser]) {
        for (const call of ['select public.get_stream_usage($1)', 'select public.get_stream_billing_owner($1)']) {
          await expect(as(persona, () => db.query(call, [owner]))).rejects.toThrow(/permission denied/);
        }
        await expect(as(persona, () => db.query('select public.list_over_budget_streams(1)'))).rejects.toThrow(/permission denied/);
        await expect(as(persona, () => db.query('select * from app_private.stream_allowances'))).rejects.toThrow(/permission denied/);
      }
      await as({ name: 'service', account: null, role: 'service_role' }, () => db.query('select * from public.get_stream_usage($1)', [owner]));
    });

    it('still lets the sweep pre-check run when nothing is due', async () => {
      await db.exec(`update public.match_streams set started_at = now() where id = '${legacyLive}'`);
      await expect(db.query('select app_private.request_stream_sweep()')).resolves.toBeDefined();
    });
  });

  describe('stream reports', () => {
    // The statement PostgREST runs for streamApi.report: upsert with
    // onConflict 'stream_id,reporter_id', ignoreDuplicates, return=minimal.
    const report = (persona: Persona, reason = 'INAPPROPRIATE', details: string | null = 'Bad', streamId = stream) => as(persona, () => db.query(
      `with pgrst_source as (insert into public.stream_reports(stream_id, reason, details)
         select s.stream_id, s.reason, s.details from json_to_record($1::json) as s(stream_id uuid, reason text, details text)
         on conflict (stream_id, reporter_id) do nothing returning 1)
       select count(*) from pgrst_source`, [JSON.stringify({ stream_id: streamId, reason, details })]));

    it('lets a viewer report once; repeats are ignored', async () => {
      await addStream(stream, publicMatch, 'TOURNAMENT');
      await report(memberUser);
      await report(memberUser, 'OTHER');
      const rows = (await db.query('select reporter_id, reason from public.stream_reports')).rows;
      expect(rows).toEqual([{ reporter_id: member, reason: 'INAPPROPRIATE' }]);
    });

    it('refuses people who cannot view the stream, guests, spoofed reporters and bad input', async () => {
      await addStream(stream, publicMatch, 'TOURNAMENT');
      await expect(report(strangerUser)).rejects.toThrow(/row-level security/);
      await expect(report(anonGuest)).rejects.toThrow(/permission denied/);
      await expect(as(memberUser, () => db.query(`insert into public.stream_reports(stream_id, reporter_id, reason) values ($1, $2, 'OTHER')`, [stream, organiser])))
        .rejects.toThrow(/permission denied/);
      await expect(report(memberUser, 'SPAM')).rejects.toThrow(/check constraint/);
      await expect(report(memberUser, 'OTHER', 'x'.repeat(501))).rejects.toThrow(/check constraint/);
      expect((await db.query('select * from public.stream_reports')).rows).toEqual([]);
    });

    it('gives clients no update or delete, and only the upsert key of their own reports', async () => {
      await addStream(stream, publicMatch, 'PUBLIC');
      await report(strangerUser);
      for (const sql of ['select * from public.stream_reports', 'select id from public.stream_reports', 'select reason, details from public.stream_reports',
        "update public.stream_reports set reason = 'OTHER'", 'delete from public.stream_reports']) {
        await expect(as(strangerUser, () => db.query(sql))).rejects.toThrow(/permission denied/);
      }
      // ON CONFLICT needs SELECT on the conflict columns and checks the new row against SELECT policies.
      const key = 'select stream_id, reporter_id from public.stream_reports';
      expect((await as(strangerUser, () => db.query(key))).rows).toEqual([{ stream_id: stream, reporter_id: stranger }]);
      expect((await as(memberUser, () => db.query(key))).rows).toEqual([]);
      await expect(as(anonGuest, () => db.query(key))).rejects.toThrow(/permission denied/);
      const policies = await db.query<{ cmd: string }>("select cmd from pg_policies where tablename = 'stream_reports' order by cmd");
      expect(policies.rows.map(row => row.cmd)).toEqual(['INSERT', 'SELECT']);
    });
  });

  describe('platform admins and ops view', () => {
    const isAdmin = (persona: Persona) => as(persona, async () =>
      (await db.query<{ admin: boolean }>('select public.is_stream_platform_admin() as admin')).rows[0].admin);

    it('recognises platform admins only', async () => {
      const adminUser: Persona = { name: 'admin', account: admin, role: 'authenticated' };
      expect(await isAdmin(adminUser)).toBe(false);
      await db.query('insert into app_private.platform_admins(user_id) values ($1)', [admin]);
      expect(await isAdmin(adminUser)).toBe(true);
      expect(await isAdmin(organiserUser)).toBe(false);
      await expect(isAdmin(anonGuest)).rejects.toThrow(/permission denied/);
      await expect(as(adminUser, () => db.query('select * from app_private.platform_admins'))).rejects.toThrow(/permission denied/);
    });

    it('lists active streams with minutes, open reports and the last error, for the service role only', async () => {
      await addStream(stream, publicMatch, 'PUBLIC', 'LIVE', new Date(Date.now() - 10 * 60_000).toISOString());
      await db.query(`update public.match_streams set last_error_code = 'ERR_GOP_OUT_OF_RANGE', last_error_at = now() where id = $1`, [stream]);
      await db.query(`insert into public.stream_reports(stream_id, reporter_id, reason) values ($1, $2, 'OTHER'), ($1, $3, 'PRIVACY')`, [stream, stranger, member]);
      await db.query('update public.stream_reports set resolved_at = now() where reporter_id = $1', [member]);
      const row = (await db.query<Record<string, unknown>>('select * from app_private.stream_ops where stream_id = $1', [stream])).rows[0];
      expect(row).toMatchObject({ match_id: publicMatch, tournament_id: tournament, billing_owner_id: owner, status: 'LIVE', open_reports: 1, last_error_code: 'ERR_GOP_OUT_OF_RANGE' });
      expect(Number(row.minutes_live)).toBeCloseTo(10, 0);
      expect((await db.query('select stream_id from app_private.stream_ops where stream_id = $1', [legacyEnded])).rows).toEqual([]);
      await expect(as(organiserUser, () => db.query('select * from app_private.stream_ops'))).rejects.toThrow(/permission denied/);
    });
  });

  describe('live score fan-out', () => {
    it('installs the broadcast triggers because realtime.send exists', async () => {
      const triggers = (await db.query<{ tgname: string }>(
        "select tgname from pg_trigger where tgname like '%broadcast_feed' order by tgname")).rows.map(row => row.tgname);
      expect(triggers).toEqual(['match_events_broadcast_feed', 'match_snapshots_broadcast_feed', 'matches_broadcast_feed']);
    });

    it('sends one event message per match_events insert and one event_removed per delete', async () => {
      const id = await recordEvent(publicMatch, 7);
      const sent = await messages();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ topic: matchFeedTopic(publicMatch), event: MATCH_FEED_EVENTS.event, private: true });
      expect(sent[0].payload).toEqual({
        matchId: publicMatch,
        event: { id, match_id: publicMatch, sequence: 7, kind: 'BALL_RECORDED', payload: { runs: 4 }, created_at: expect.any(String), client_event_id: expect.stringMatching(/^client-/) },
      });
      expect(Number.isNaN(Date.parse(String((sent[0].payload.event as { created_at: string }).created_at)))).toBe(false);
      await db.exec('delete from realtime.messages');
      await db.query('delete from public.match_events where id = $1', [id]);
      expect(await messages()).toEqual([{ topic: matchFeedTopic(publicMatch), event: MATCH_FEED_EVENTS.eventRemoved, private: true, payload: { matchId: publicMatch, id, sequence: 7 } }]);
    });

    it('does not broadcast each removed event while deleting its parent match', async () => {
      const matchId = '00000000-0000-4000-8000-000000000023';
      await db.query(`insert into public.matches(id, team_a_id, team_b_id, format, visibility, created_by)
        values ($1, $2, $3, 'T20', 'PUBLIC', $4)`, [matchId, teamA, teamB, friendlyCreator]);
      await recordEvent(matchId, 1);
      await recordEvent(matchId, 2);
      await db.exec('delete from realtime.messages');
      await db.query('delete from public.matches where id = $1', [matchId]);
      expect(await messages()).toEqual([]);
    });

    it('sends one snapshot message per snapshot change, mapped from the scoreboard', async () => {
      await db.query(`insert into public.match_snapshots(match_id, latest_sequence, scoreboard, scorecard, updated_at)
        values ($1, 12, '{"innings_id": "00000000-0000-4000-8000-0000000000ff", "total_runs": 54, "total_wickets": 2, "legal_balls": 37}', '{}', '2026-12-14T10:00:00Z')`, [publicMatch]);
      await db.query(`update public.match_snapshots set latest_sequence = 13, scoreboard = scoreboard || '{"total_runs": 55, "legal_balls": 38}' where match_id = $1`, [publicMatch]);
      await db.query('update public.match_snapshots set latest_sequence = latest_sequence where match_id = $1', [publicMatch]);
      const sent = (await messages()).filter(message => message.event === MATCH_FEED_EVENTS.snapshot);
      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatchObject({ topic: matchFeedTopic(publicMatch), private: true });
      expect(sent[0].payload).toEqual({
        matchId: publicMatch, inningsId: '00000000-0000-4000-8000-0000000000ff', runs: 54, wickets: 2, legalBalls: 37, latestSequence: 12, updatedAt: expect.any(String),
      });
      expect(Date.parse(String(sent[0].payload.updatedAt))).toBe(Date.parse('2026-12-14T10:00:00Z'));
      expect(sent[1].payload).toMatchObject({ runs: 55, wickets: 2, legalBalls: 38, latestSequence: 13 });
    });

    it('sends match changes, and status changes of PUBLIC matches to live-matches', async () => {
      await db.query(`update public.matches set status = 'INNINGS_BREAK' where id = $1`, [publicMatch]);
      expect((await messages()).map(message => [message.topic, message.event, message.payload.status])).toEqual([
        [matchFeedTopic(publicMatch), MATCH_FEED_EVENTS.match, 'INNINGS_BREAK'],
        [LIVE_MATCHES_TOPIC, MATCH_FEED_EVENTS.match, 'INNINGS_BREAK'],
      ]);
      await db.exec('delete from realtime.messages');
      await db.query(`update public.matches set status = 'INNINGS_BREAK' where id = $1`, [privateMatch]);
      expect((await messages()).map(message => message.topic)).toEqual([matchFeedTopic(privateMatch)]);
      await db.exec('delete from realtime.messages');
      await db.query(`update public.matches set current_sequence = current_sequence + 1, updated_at = now() where id = $1`, [publicMatch]);
      expect(await messages()).toEqual([]);
      const message = (await (async () => {
        await db.query(`update public.matches set toss_choice = 'BAT' where id = $1`, [publicMatch]);
        return messages();
      })());
      expect(message).toHaveLength(1);
      expect(message[0].payload).toEqual({ matchId: publicMatch, status: 'INNINGS_BREAK', updatedAt: expect.any(String) });
    });

    it('never fails or blocks a scoring write when Realtime fails', async () => {
      await db.exec("select set_config('test.realtime_fail', 'on', false)");
      try {
        await recordEvent(publicMatch, 1);
        await db.query(`insert into public.match_snapshots(match_id, latest_sequence, scoreboard, scorecard) values ($1, 1, '{"total_runs": 1}', '{}')`, [publicMatch]);
        await db.query(`update public.matches set status = 'INNINGS_BREAK' where id = $1`, [publicMatch]);
      } finally {
        await db.exec("select set_config('test.realtime_fail', '', false)");
      }
      expect((await db.query('select 1 from public.match_events where match_id = $1', [publicMatch])).rows).toHaveLength(1);
      expect((await db.query('select 1 from public.match_snapshots where match_id = $1', [publicMatch])).rows).toHaveLength(1);
      expect((await db.query<{ status: string }>('select status::text from public.matches where id = $1', [publicMatch])).rows[0].status).toBe('INNINGS_BREAK');
      expect(await messages()).toEqual([]);
    });

    it('reads scoreboard numbers defensively', async () => {
      const toInt = async (value: string) => (await db.query<{ n: number }>('select app_private.feed_int($1::jsonb) as n', [value])).rows[0].n;
      expect([await toInt('5'), await toInt('"7"'), await toInt('"oops"'), await toInt('null'), await toInt('1e12'), await toInt('{}')]).toEqual([5, 7, 0, 0, 0, 0]);
    });
  });

  describe('realtime authorization', () => {
    it('lets exactly the people who can read a match events join its feed', async () => {
      for (const matchId of [publicMatch, privateMatch, friendly]) await recordEvent(matchId, 1);
      for (const matchId of [publicMatch, privateMatch, friendly]) {
        for (const persona of PERSONAS) {
          const expected = await canReadEvents(persona, matchId);
          expect({ persona: persona.name, matchId, allowed: await canJoin(persona, matchFeedTopic(matchId)) })
            .toEqual({ persona: persona.name, matchId, allowed: expected });
        }
      }
      // Today: guests read PUBLIC matches only; every signed-in user reads every match.
      expect(await canJoin(anonGuest, matchFeedTopic(publicMatch))).toBe(true);
      expect(await canJoin(anonGuest, matchFeedTopic(privateMatch))).toBe(false);
      expect(await canJoin(strangerUser, matchFeedTopic(privateMatch))).toBe(true);
    });

    it('opens live-matches to guests and users, and rejects malformed or unknown topics', async () => {
      for (const persona of PERSONAS) expect(await canJoin(persona, LIVE_MATCHES_TOPIC)).toBe(true);
      for (const topic of ['match-feed:not-a-uuid', 'match-feed:', `match-feed:${teamA}`, `match-feed:${publicMatch}x`]) {
        expect(await canJoin(strangerUser, topic)).toBe(false);
      }
      expect(await canJoin(strangerUser, 'some-other-room')).toBe(false);
    });

    it('never lets clients send on feed topics', async () => {
      for (const persona of PERSONAS) {
        for (const topic of [matchFeedTopic(publicMatch), LIVE_MATCHES_TOPIC]) expect(await canSend(persona, topic)).toBe(false);
      }
    });

    it('stays exact even if a broad permissive policy is added later', async () => {
      await db.exec(`create policy test_open_read on realtime.messages for select to anon, authenticated using (true);
        create policy test_open_send on realtime.messages for insert to anon, authenticated with check (true);`);
      try {
        expect(await canJoin(anonGuest, matchFeedTopic(privateMatch))).toBe(false);
        expect(await canJoin(anonGuest, 'some-other-room')).toBe(true);
        expect(await canSend(strangerUser, matchFeedTopic(publicMatch))).toBe(false);
        expect(await canSend(strangerUser, LIVE_MATCHES_TOPIC)).toBe(false);
        expect(await canSend(strangerUser, 'some-other-room')).toBe(true);
      } finally {
        await db.exec('drop policy test_open_read on realtime.messages; drop policy test_open_send on realtime.messages;');
      }
    });

    it('grants anon EXECUTE on the policy helpers without USAGE on app_private', async () => {
      const privileges = (await db.query<{ usage: boolean; receive: boolean; topic: boolean }>(`select
        has_schema_privilege('anon', 'app_private', 'USAGE') as usage,
        has_function_privilege('anon', 'app_private.can_receive_match_feed(text)', 'EXECUTE') as receive,
        has_function_privilege('anon', 'app_private.is_match_feed_topic(text)', 'EXECUTE') as topic`)).rows[0];
      expect(privileges).toEqual({ usage: false, receive: true, topic: true });
      for (const fn of ['send_match_feed(text, text, jsonb)', 'broadcast_match_event()', 'stream_minutes_used(uuid, timestamptz)']) {
        const result = await db.query<{ ok: boolean }>(`select has_function_privilege('authenticated', 'app_private.${fn}', 'EXECUTE') as ok`);
        expect(result.rows[0].ok).toBe(false);
      }
    });
  });
});

describe('streaming scale stage 1 migration without a realtime schema', () => {
  it('applies, skips the feed triggers and policies, and scoring still works', async () => {
    const plain = new PGlite({ extensions: { pg_trgm } });
    try {
      await plain.exec(SUPABASE_STUBS);
      await applyMigrations(plain, migrationFiles());
      const triggers = await plain.query("select tgname from pg_trigger where tgname like '%broadcast_feed'");
      expect(triggers.rows).toEqual([]);
      expect((await plain.query("select to_regclass('realtime.messages') as messages")).rows[0]).toEqual({ messages: null });
      await plain.exec(`insert into auth.users(id) values ('${owner}'); insert into public.profiles(id, display_name) values ('${owner}', 'Owner');
        insert into public.teams(id, name, short_name, color_hex) values ('${teamA}', 'A', 'A', '#000000'), ('${teamB}', 'B', 'B', '#000000');
        insert into public.matches(id, team_a_id, team_b_id, format, visibility, created_by) values ('${friendly}', '${teamA}', '${teamB}', 'T20', 'PUBLIC', '${owner}');
        insert into public.match_events(match_id, client_event_id, sequence, kind, payload) values ('${friendly}', 'c1', 1, 'BALL_RECORDED', '{}');`);
    } finally {
      await plain.close();
    }
  }, 180_000);
});
