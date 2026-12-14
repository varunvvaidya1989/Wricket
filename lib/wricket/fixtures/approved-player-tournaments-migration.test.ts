import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const migration = (name: string) => readFileSync(resolve(__dirname, '../../../supabase/migrations', name), 'utf8');
const owner = '00000000-0000-4000-8000-000000000001';
const player = '00000000-0000-4000-8000-000000000002';
const stranger = '00000000-0000-4000-8000-000000000003';
const tournament = '00000000-0000-4000-8000-000000000004';
const team = '00000000-0000-4000-8000-000000000005';
const identity = '00000000-0000-4000-8000-000000000006';
let db: PGlite;

async function list(account: string, role = 'authenticated') {
  await db.exec(`set role ${role}`);
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [account]);
    return (await db.query('select * from public.list_relevant_tournament_ids()')).rows;
  } finally { await db.exec('reset role'); }
}

describe('approved players in My tournaments', () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`create role authenticated; create role anon;
      create schema app_private; create schema auth;
      grant usage on schema app_private,auth to authenticated,anon;
      create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      create table tournaments(id uuid primary key,created_by uuid,visibility text default 'PUBLIC');
      create table teams(id uuid primary key,tournament_id uuid);
      create table players(id uuid primary key,profile_id uuid,created_by uuid,display_name text);
      create table team_players(team_id uuid,player_id uuid);
      create table team_account_members(team_id uuid,account_id uuid,status text);
      create table tournament_members(tournament_id uuid,account_id uuid,status text);
      create table tournament_follows(tournament_id uuid,account_id uuid,status text,updated_at timestamptz,
        unique(tournament_id,account_id));
      create table tournament_player_registrations(tournament_id uuid,account_id uuid,status text);
      alter table tournament_player_registrations enable row level security;
      grant select on tournament_player_registrations to authenticated;
      create policy own_registration on tournament_player_registrations to authenticated using(account_id=auth.uid());`);
    await db.exec(migration('20260804100454_relevant_tournament_list.sql'));
    // A registration approved before rollout must become visible without backfill.
    await db.exec(`insert into tournaments values('${tournament}','${owner}');
      insert into tournament_player_registrations values('${tournament}','${player}','APPROVED');`);
    expect(await list(player)).toEqual([]);
    await db.exec(migration('20261119091937_include_approved_players_in_my_tournaments.sql'));
    expect(await list(player)).toEqual([{ tournament_id: tournament, eligibility_reason: 'TOURNAMENT_MEMBER' }]);
  });
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec(`truncate tournaments,teams,players,team_players,team_account_members,tournament_members,tournament_follows,tournament_player_registrations;
      insert into tournaments values('${tournament}','${owner}');
      insert into teams values('${team}','${tournament}');
      insert into players values('${identity}','${player}','${owner}','Player');`);
  });

  it('shows approval immediately without team allocation, payment or a manual follow', async () => {
    await db.exec(`insert into tournament_player_registrations values('${tournament}','${player}','PENDING')`);
    expect(await list(player)).toEqual([]);
    await db.exec("update tournament_player_registrations set status='APPROVED'");
    expect(await list(player)).toEqual([{ tournament_id: tournament, eligibility_reason: 'TOURNAMENT_MEMBER' }]);
    expect(await list(stranger)).toEqual([]);
  });

  it.each(['PENDING', 'REJECTED', 'WITHDRAWN'])('excludes %s applications', async status => {
    await db.query('insert into tournament_player_registrations values($1,$2,$3)', [tournament, player, status]);
    expect(await list(player)).toEqual([]);
  });

  it('removes approval-only eligibility when approval is revoked', async () => {
    await db.exec(`insert into tournament_player_registrations values('${tournament}','${player}','APPROVED')`);
    expect(await list(player)).toHaveLength(1);
    await db.exec("update tournament_player_registrations set status='WITHDRAWN'");
    expect(await list(player)).toEqual([]);
  });

  it('includes an account-linked roster player without a team account membership', async () => {
    await db.exec(`insert into team_players values('${team}','${identity}')`);
    expect(await list(player)).toEqual([{ tournament_id: tournament, eligibility_reason: 'MY_TEAM' }]);
    expect(await list(stranger)).toEqual([]);
    await db.exec('delete from team_players');
    expect(await list(player)).toEqual([]);
  });

  it('does not infer identity from the player creator or display name', async () => {
    await db.exec(`update players set profile_id=null,created_by='${player}',display_name='${player}';
      insert into team_players values('${team}','${identity}')`);
    expect(await list(player)).toEqual([]);
  });

  it('deduplicates overlapping participation and preserves owner/team precedence', async () => {
    await db.exec(`insert into tournament_player_registrations values('${tournament}','${player}','APPROVED');
      insert into tournament_members values('${tournament}','${player}','ACTIVE');
      insert into tournament_follows values('${tournament}','${player}','ACTIVE',now());
      insert into team_players values('${team}','${identity}');`);
    expect(await list(player)).toEqual([{ tournament_id: tournament, eligibility_reason: 'MY_TEAM' }]);
    await db.exec(`update tournaments set created_by='${player}'`);
    expect(await list(player)).toEqual([{ tournament_id: tournament, eligibility_reason: 'OWNER' }]);
  });

  it('retains active team, staff and follower relationships and excludes inactive ones', async () => {
    await db.exec(`insert into team_account_members values('${team}','${player}','ACTIVE')`);
    expect(await list(player)).toEqual([{ tournament_id: tournament, eligibility_reason: 'MY_TEAM' }]);
    await db.exec("update team_account_members set status='INACTIVE'");
    expect(await list(player)).toEqual([]);
    await db.exec(`insert into tournament_members values('${tournament}','${player}','ACTIVE')`);
    expect(await list(player)).toEqual([{ tournament_id: tournament, eligibility_reason: 'TOURNAMENT_MEMBER' }]);
    await db.exec("update tournament_members set status='INACTIVE'");
    await db.exec(`insert into tournament_follows values('${tournament}','${player}','ACTIVE',now())`);
    expect(await list(player)).toEqual([{ tournament_id: tournament, eligibility_reason: 'FOLLOWING' }]);
    await db.exec("update tournament_follows set status='INACTIVE'");
    expect(await list(player)).toEqual([]);
  });

  it('does not expose participation to signed-out or anonymous callers', async () => {
    expect(await list('')).toEqual([]);
    await expect(list(player, 'anon')).rejects.toThrow('permission denied');
  });
});
