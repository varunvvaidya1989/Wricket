import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const sql = readFileSync(resolve(__dirname, '../../supabase/migrations/20261214100000_match_streams.sql'), 'utf8');

const owner = '00000000-0000-4000-8000-000000000001';
const coOrganiser = '00000000-0000-4000-8000-000000000002';
const scorer = '00000000-0000-4000-8000-000000000003';
const player = '00000000-0000-4000-8000-000000000004';
const follower = '00000000-0000-4000-8000-000000000005';
const stranger = '00000000-0000-4000-8000-000000000006';
const friendlyCreator = '00000000-0000-4000-8000-000000000007';
const tournament = '00000000-0000-4000-8000-000000000010';
const teamA = '00000000-0000-4000-8000-000000000011';
const teamB = '00000000-0000-4000-8000-000000000012';
const match = '00000000-0000-4000-8000-000000000020';
const friendly = '00000000-0000-4000-8000-000000000021';
const streamId = '00000000-0000-4000-8000-000000000030';

let db: PGlite;

async function as<T>(account: string | null, role: 'anon' | 'authenticated', run: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${role}`);
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [account ?? '']);
    return await run();
  } finally { await db.exec('reset role'); }
}

const visibleStreams = (account: string | null, role: 'anon' | 'authenticated' = account ? 'authenticated' : 'anon') =>
  as(account, role, async () => (await db.query<{ id: string }>('select id from public.match_streams')).rows.map(row => row.id));

const canStream = (account: string, matchId = match) =>
  as(account, 'authenticated', async () =>
    (await db.query<{ allowed: boolean }>('select public.can_stream_cricket_match($1) as allowed', [matchId])).rows[0].allowed);

async function addStream(visibility: string, matchId = match, status = 'LIVE', id = streamId) {
  await db.query(`insert into public.match_streams(id, match_id, status, visibility, provider_input_id, playback_url, ended_at)
    values ($1, $2, $3, $4, $5, 'https://customer-abc.cloudflarestream.com/x/manifest/video.m3u8', $6)`,
  [id, matchId, status, visibility, `input${id.slice(-8)}`, ['ENDED', 'FAILED'].includes(status) ? new Date().toISOString() : null]);
}

describe('match_streams migration', () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create schema app_private; create schema auth;
      grant usage on schema app_private, auth to authenticated;
      grant usage on schema auth to anon;
      grant usage on schema public to anon, authenticated, service_role;
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create publication supabase_realtime;
      create table public.profiles(id uuid primary key);
      create table public.tournaments(id uuid primary key, created_by uuid, visibility text not null default 'PRIVATE', guest_viewing boolean not null default false);
      create table public.tournament_members(tournament_id uuid, account_id uuid, role text, status text);
      create table public.teams(id uuid primary key, tournament_id uuid);
      create table public.team_account_members(team_id uuid, account_id uuid, status text);
      create table public.matches(id uuid primary key, tournament_id uuid, team_a_id uuid, team_b_id uuid,
        visibility text not null default 'PRIVATE', status text not null default 'SCHEDULED', created_by uuid);
      create table public.match_follows(match_id uuid, account_id uuid, status text);
      create table public.tournament_follows(tournament_id uuid, account_id uuid, status text);
      create function app_private.can_manage_cricket_tournament(p_tournament_id uuid)
      returns boolean language sql stable security definer set search_path = '' as $$
        select auth.uid() is not null and exists (select 1 from public.tournaments t where t.id = p_tournament_id and (
          t.created_by = auth.uid() or exists (select 1 from public.tournament_members m where m.tournament_id = t.id
            and m.account_id = auth.uid() and m.role = 'ADMIN' and m.status = 'ACTIVE')))
      $$;`);
    await db.exec(sql);
  });
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec(`truncate public.match_streams, public.tournaments, public.tournament_members, public.teams,
        public.team_account_members, public.matches, public.match_follows, public.tournament_follows;
      insert into public.tournaments values ('${tournament}', '${owner}', 'PUBLIC', false);
      insert into public.tournament_members values ('${tournament}', '${coOrganiser}', 'ADMIN', 'ACTIVE'),
        ('${tournament}', '${scorer}', 'SCORER', 'ACTIVE');
      insert into public.teams values ('${teamA}', '${tournament}'), ('${teamB}', '${tournament}');
      insert into public.team_account_members values ('${teamA}', '${player}', 'ACTIVE');
      insert into public.matches values ('${match}', '${tournament}', '${teamA}', '${teamB}', 'PUBLIC', 'IN_PROGRESS', '${owner}'),
        ('${friendly}', null, '${teamA}', '${teamB}', 'PUBLIC', 'IN_PROGRESS', '${friendlyCreator}');`);
  });

  it('enables RLS and defines no client write policies or grants', async () => {
    expect(sql).toMatch(/alter table public\.match_streams enable row level security/);
    expect(sql).not.toMatch(/create policy[^;]*for\s+(insert|update|delete|all)/i);
    const policies = await db.query<{ cmd: string }>("select cmd from pg_policies where tablename = 'match_streams'");
    expect(policies.rows.map(row => row.cmd)).toEqual(['SELECT']);
    for (const role of ['anon', 'authenticated'] as const) {
      await expect(as(owner, role, () => db.query(`insert into public.match_streams(match_id) values ('${match}')`))).rejects.toThrow(/permission denied/);
    }
    await addStream('PUBLIC');
    await expect(as(owner, 'authenticated', () => db.query("update public.match_streams set status = 'ENDED'"))).rejects.toThrow(/permission denied/);
    await expect(as(owner, 'authenticated', () => db.query('delete from public.match_streams'))).rejects.toThrow(/permission denied/);
  });

  it('hides server-only columns from clients', async () => {
    await addStream('PUBLIC');
    await expect(as(owner, 'authenticated', () => db.query('select provider_input_id from public.match_streams'))).rejects.toThrow(/permission denied/);
    await expect(as(owner, 'authenticated', () => db.query('select created_by from public.match_streams'))).rejects.toThrow(/permission denied/);
    const row = await as(owner, 'authenticated', () => db.query('select id, match_id, sport, status, visibility, playback_url, replay_url, started_at, ended_at, created_at from public.match_streams'));
    expect(row.rows).toHaveLength(1);
    expect(sql).not.toMatch(/stream_?key/i);
  });

  it('publishes the table for realtime', async () => {
    const published = await db.query("select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'match_streams'");
    expect(published.rows).toHaveLength(1);
  });

  it('allows only one active stream per match', async () => {
    await addStream('PUBLIC', match, 'LIVE');
    await expect(addStream('PUBLIC', match, 'CREATED', '00000000-0000-4000-8000-000000000031')).rejects.toThrow(/match_streams_one_active_per_match/);
    await db.exec(`update public.match_streams set status = 'ENDED', ended_at = now()`);
    await addStream('PUBLIC', match, 'CREATED', '00000000-0000-4000-8000-000000000031');
    await expect(db.query(`insert into public.match_streams(match_id, status) values ('${friendly}', 'ENDED')`)).rejects.toThrow(/terminal_has_end/);
  });

  it('lets the scorer, organisers and a friendly creator stream, and nobody else', async () => {
    expect(await canStream(owner)).toBe(true);
    expect(await canStream(coOrganiser)).toBe(true);
    expect(await canStream(scorer)).toBe(true);
    expect(await canStream(player)).toBe(false);
    expect(await canStream(stranger)).toBe(false);
    expect(await canStream(friendlyCreator, friendly)).toBe(true);
    expect(await canStream(owner, friendly)).toBe(false);
    await db.exec(`update public.tournament_members set status = 'SUSPENDED' where account_id = '${scorer}'`);
    expect(await canStream(scorer)).toBe(false);
    await expect(as(null, 'anon', () => db.query('select public.can_stream_cricket_match($1)', [match]))).rejects.toThrow(/permission denied/);
  });

  it('gives anon no USAGE on app_private; guests read through EXECUTE on the policy helper only', async () => {
    expect(sql).not.toMatch(/grant usage on schema app_private/i);
    const privileges = await db.query<{ usage: boolean; execute: boolean }>(`select
      has_schema_privilege('anon', 'app_private', 'USAGE') as usage,
      has_function_privilege('anon', 'app_private.can_view_match_stream(uuid, text)', 'EXECUTE') as execute`);
    expect(privileges.rows[0]).toEqual({ usage: false, execute: true });
    await db.exec('update public.tournaments set guest_viewing = true');
    await addStream('PUBLIC');
    expect(await visibleStreams(null)).toEqual([streamId]);
    await expect(as(null, 'anon', () => db.query('select app_private.can_view_match_stream($1, $2)', [match, 'PUBLIC'])))
      .rejects.toThrow(/permission denied for schema app_private/);
  });

  it('records when the status last changed', async () => {
    await addStream('PUBLIC', match, 'LIVE');
    await db.exec(`update public.match_streams set status_changed_at = '2000-06-01T00:00:00Z', updated_at = '2000-06-01T00:00:00Z'`);
    await db.exec(`update public.match_streams set replay_url = 'https://example.test/r.m3u8'`);
    const unchanged = await db.query<{ changed: Date; updated: Date }>('select status_changed_at as changed, updated_at as updated from public.match_streams');
    expect(unchanged.rows[0].changed.getUTCFullYear()).toBe(2000);
    expect(unchanged.rows[0].updated.getUTCFullYear()).toBeGreaterThan(2000);
    await db.exec(`update public.match_streams set status = 'RECONNECTING'`);
    const changed = await db.query<{ changed: Date }>('select status_changed_at as changed from public.match_streams');
    expect(changed.rows[0].changed.getUTCFullYear()).toBeGreaterThan(2000);
  });

  it('schedules the sweep only where pg_cron exists and keeps the trigger function private', async () => {
    expect(sql).toMatch(/extname = 'pg_cron'[\s\S]*extname = 'pg_net'[\s\S]*cron\.schedule\('sportstage-stream-sweep', '\* \* \* \* \*'/);
    // Thresholds match stream-sweep (constants.mjs): 3 min reconnecting, 15 min created, 360 min max.
    expect(sql).toContain("status = 'RECONNECTING' and s.status_changed_at < now() - interval '3 minutes'");
    expect(sql).toContain("s.created_at < now() - interval '15 minutes'");
    expect(sql).toContain("s.started_at < now() - interval '360 minutes'");
    // Nothing due: returns without touching pg_net or Vault (absent in PGlite).
    await addStream('PUBLIC', match, 'LIVE');
    await expect(db.query('select app_private.request_stream_sweep()')).resolves.toBeDefined();
    for (const role of ['anon', 'authenticated'] as const) {
      await expect(as(owner, role, () => db.query('select app_private.request_stream_sweep()'))).rejects.toThrow(/permission denied/);
    }
  });

  it('shows PUBLIC streams to signed-in users, and to guests only with guest viewing on', async () => {
    await addStream('PUBLIC');
    expect(await visibleStreams(stranger)).toEqual([streamId]);
    expect(await visibleStreams(null)).toEqual([]);
    await db.exec('update public.tournaments set guest_viewing = true');
    expect(await visibleStreams(null)).toEqual([streamId]);
  });

  it('never widens a private match or tournament', async () => {
    await addStream('PUBLIC');
    await db.exec(`update public.tournaments set visibility = 'PRIVATE', guest_viewing = true`);
    expect(await visibleStreams(stranger)).toEqual([]);
    expect(await visibleStreams(player)).toEqual([streamId]);
    await db.exec(`update public.tournaments set visibility = 'PUBLIC'; update public.matches set visibility = 'PRIVATE'`);
    expect(await visibleStreams(stranger)).toEqual([]);
    expect(await visibleStreams(null)).toEqual([]);
    expect(await visibleStreams(coOrganiser)).toEqual([streamId]);
  });

  it('limits TOURNAMENT streams to members, players and streamers', async () => {
    await addStream('TOURNAMENT');
    await db.exec(`insert into public.match_follows values ('${match}', '${follower}', 'ACTIVE')`);
    for (const account of [owner, coOrganiser, scorer, player]) expect(await visibleStreams(account)).toEqual([streamId]);
    for (const account of [follower, stranger]) expect(await visibleStreams(account)).toEqual([]);
    await db.exec('update public.tournaments set guest_viewing = true');
    expect(await visibleStreams(null)).toEqual([]);
  });

  it('adds match and tournament followers for FOLLOWERS streams', async () => {
    await addStream('FOLLOWERS');
    expect(await visibleStreams(follower)).toEqual([]);
    await db.exec(`insert into public.match_follows values ('${match}', '${follower}', 'ACTIVE')`);
    expect(await visibleStreams(follower)).toEqual([streamId]);
    await db.exec(`truncate public.match_follows; insert into public.tournament_follows values ('${tournament}', '${follower}', 'ACTIVE')`);
    expect(await visibleStreams(follower)).toEqual([streamId]);
    expect(await visibleStreams(stranger)).toEqual([]);
    expect(await visibleStreams(player)).toEqual([streamId]);
  });

  it('shows a friendly match TOURNAMENT stream to its teams and creator only', async () => {
    await addStream('TOURNAMENT', friendly);
    expect(await visibleStreams(friendlyCreator)).toEqual([streamId]);
    expect(await visibleStreams(player)).toEqual([streamId]);
    expect(await visibleStreams(stranger)).toEqual([]);
  });
});
