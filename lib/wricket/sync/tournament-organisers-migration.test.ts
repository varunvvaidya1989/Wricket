import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const sql = (name: string) => readFileSync(resolve(__dirname, '../../../supabase/migrations', name), 'utf8');
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const owner = id(1), admin = id(2), scorer = id(3), outsider = id(4), tournament = id(5), otherTournament = id(6);
let db: PGlite;
async function call<T = Record<string, unknown>>(account: string, query: string, params: unknown[] = [], role = 'authenticated') {
  return db.transaction(async tx => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [account]);
    await tx.exec('set local role ' + role);
    return (await tx.query<T>(query, params)).rows;
  });
}
const grant = (enabled = true, actor = owner, target = admin) => call(actor,
  'select public.set_cricket_tournament_organiser($1,$2,$3)', [tournament, target, enabled]);
const access = (account = admin) => call<{ access: string | null }>(account,
  'select public.get_cricket_tournament_access($1) access', [tournament]);
const configure = (account = admin) => call(account,
  "select public.configure_tournament_registration($1,'PLAYER_POOL',true,true,true,'Entry fee','Contact organiser')", [tournament]);

describe('shared cricket organiser permissions on PostgreSQL', () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`create role anon; create role authenticated; create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;`);
    await db.exec(sql('20260710105737_initial_cloud_schema.sql'));
    await db.exec(`grant usage on schema app_private,auth to authenticated,anon;
      grant select,insert,update,delete on all tables in schema public to authenticated;
      alter table players add column role text;
      create unique index players_identity on players(profile_id) where profile_id is not null;
      alter table tournaments add column source_local_id text, add column planned_team_count integer default 4,
        add column players_per_team integer default 3, add column organizer_phone text, add column guest_viewing boolean default false;
      alter table teams add column entity_owner_id uuid, add column source_team_id uuid references teams(id) on delete set null;
      create table team_account_members(team_id uuid references teams(id) on delete cascade,account_id uuid references profiles(id),
        player_id uuid,role text,status text default 'ACTIVE',joined_at timestamptz default now(),updated_at timestamptz default now(),primary key(team_id,account_id));
      create unique index teams_source on teams(tournament_id,source_team_id) where tournament_id is not null and source_team_id is not null;`);
    await db.exec('create publication supabase_realtime');
    await db.exec(sql('20260723151201_add_fixture_generation_engine.sql'));
    await db.exec(sql('20260723171526_allow_creator_tournament_upsert.sql'));
    await db.exec(sql('20260804091557_scorer_directory_and_assignments.sql'));
    await db.exec(sql('20261010110748_add_tournament_registration_foundations.sql'));
    await db.exec(sql('20261010120051_add_tournament_team_applications_and_claims.sql'));
    await db.exec(sql('20261010124734_add_tournament_participation_and_forms.sql'));
    await db.exec(sql('20261010095815_add_tournament_team_removal.sql'));
    await db.exec(`alter table matches add column fixture_match_id uuid references fixture_matches(id);
      create unique index fixture_pair on fixture_matches(stage_id,round_id,team_a_id,team_b_id,leg);
      grant select,insert,update,delete on fixture_stages,fixture_groups,fixture_matches,knockout_brackets,fixture_tie_resolutions to authenticated;
      set check_function_bodies = false;`);
    await db.exec(sql('20261011034940_harden_cricket_fixture_transactions.sql'));
    await db.exec(`create schema storage;
      create table storage.objects(bucket_id text,name text,owner_id text);
      alter table storage.objects enable row level security;
      grant usage on schema storage to authenticated;
      grant select,insert,update,delete on storage.objects to authenticated;
      create policy tournament_media_update_own on storage.objects for update to authenticated using(owner_id = auth.uid()::text);
      create policy tournament_media_delete_own on storage.objects for delete to authenticated using(owner_id = auth.uid()::text);`);
    // PostgreSQL defers bodies unrelated to this suite, while executing the whole migration.
    await db.exec(sql('20261212133954_shared_cricket_organisers.sql'));
    const originalDeletion = sql('20260804170445_owner_delete_tournament_cascade.sql');
    await db.exec(originalDeletion.slice(originalDeletion.indexOf('create or replace function app_private.delete_owned_tournament'), originalDeletion.indexOf('create or replace function public.list_owned_tournament_media_paths')));
    await db.exec(sql('20261011044417_preserve_authorised_whole_tournament_deletion.sql'));
  }, 30000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec(`truncate auth.users,profiles,tournaments,teams,players,storage.objects cascade;
      insert into auth.users values('${owner}'),('${admin}'),('${scorer}'),('${outsider}');
      insert into profiles(id,display_name) values('${owner}','Owner'),('${admin}','Co organiser'),('${scorer}','Scorer'),('${outsider}','Other member');
      insert into tournaments(id,name,format,start_date,created_by,organizer_phone) values('${tournament}','Kids Cup','T20','2026-12-13','${owner}','private contact'),('${otherTournament}','Other Cup','T20','2026-12-13','${outsider}',null);
      insert into tournament_members(tournament_id,account_id,role,status) values('${tournament}','${scorer}','SCORER','ACTIVE');`);
  });
  it('allows only the owner to search, grant and revoke organiser access', async () => {
    for (const account of [scorer, outsider, admin]) {
      await expect(grant(true, account)).rejects.toThrow('Only the tournament owner');
      await expect(call(account, 'select * from public.search_cricket_tournament_organisers($1,$2)', [tournament, 'Co'])).rejects.toThrow('Only the tournament owner');
    }
    await grant();
    expect(await access()).toEqual([{ access: 'ADMIN' }]);
    await expect(grant(true, admin, outsider)).rejects.toThrow('Only the tournament owner');
    await expect(grant(false, owner, owner)).rejects.toThrow('retains owner access');
    await grant();
    expect(await call(admin, 'select * from public.list_cricket_tournament_organisers($1)', [tournament])).toHaveLength(2);
    await grant(false);
    await grant(false);
    expect(await access()).toEqual([{ access: null }]);
  });
  it('denies anonymous access and direct membership escalation', async () => {
    await expect(call('', 'select public.set_cricket_tournament_organiser($1,$2,true)', [tournament, outsider], 'anon')).rejects.toThrow('permission denied');
    await expect(call(outsider, "insert into tournament_members(tournament_id,account_id,role) values($1,$2,'ADMIN')", [tournament, outsider])).rejects.toThrow();
    expect(await access(outsider)).toEqual([{ access: null }]);
  });
  it('uses live active membership and scopes permission to one tournament', async () => {
    await grant();
    expect(await call(admin, 'select public.get_cricket_tournament_access($1) access', [otherTournament])).toEqual([{ access: null }]);
    await db.exec("update tournament_members set status='SUSPENDED' where role='ADMIN'");
    expect(await access()).toEqual([{ access: null }]);
    await expect(configure()).rejects.toThrow('Only the tournament organiser');
  });
  it('lets co-organisers update details, publish registration and approve applications with private data access', async () => {
    await grant();
    expect(await call(admin, 'update tournaments set name=$1 where id=$2 returning name', ['Shared Cup', tournament])).toEqual([{ name: 'Shared Cup' }]);
    await configure();
    const application = await call<{ registration: string }>(outsider,
      "select public.submit_tournament_player_form($1,'AR','+919000000000','Private note','{}') registration", [tournament]);
    expect(await call(admin, 'select contact_phone from tournament_player_registrations')).toEqual([{ contact_phone: '+919000000000' }]);
    expect(await call(scorer, 'select contact_phone from tournament_player_registrations')).toEqual([]);
    await call(admin, "select public.review_tournament_player_registration($1,'APPROVED','DONE')", [application[0].registration]);
    await grant(false);
    expect(await call(admin, 'select contact_phone from tournament_player_registrations')).toEqual([]);
    await expect(configure()).rejects.toThrow('Only the tournament organiser');
    expect(await call(admin, 'update tournaments set name=$1 where id=$2 returning name', ['Blocked', tournament])).toEqual([]);
  });
  it('prevents changing ownership and deleting the whole tournament as a co-organiser', async () => {
    await grant();
    await expect(call(admin, 'update tournaments set created_by=$1 where id=$2', [admin, tournament])).rejects.toThrow('ownership cannot be changed');
    await expect(call(admin, 'select app_private.delete_owned_tournament($1)', [tournament])).rejects.toThrow('Only the tournament owner');
  });
  it('preserves an explicit scorer assignment through promotion and revocation', async () => {
    await call(owner, 'select public.assign_tournament_scorer($1,$2)', [tournament, scorer]);
    await grant(true, owner, scorer);
    expect(await access(scorer)).toEqual([{ access: 'ADMIN' }]);
    await grant(false, owner, scorer);
    expect(await call(scorer, 'select role from tournament_members where tournament_id=$1', [tournament])).toEqual([{ role: 'SCORER' }]);
    expect(await access(scorer)).toEqual([{ access: null }]);
  });
  it('supports scorer assignment, guest viewing and private contact for co-organisers', async () => {
    await grant();
    expect(await call(admin, 'select * from public.search_available_scorers($1,$2,20)', [tournament, 'Other'])).toHaveLength(1);
    await call(admin, 'select public.assign_tournament_scorer($1,$2)', [tournament, outsider]);
    expect(await call(outsider, 'select * from public.list_tournament_scorers($1)', [tournament])).toHaveLength(1);
    expect(await call(admin, 'select phone from app_private.get_tournament_organizer_contact($1)', [tournament])).toEqual([{ phone: 'private contact' }]);
    expect(await call(scorer, 'select phone from app_private.get_tournament_organizer_contact($1)', [tournament])).toEqual([{ phone: null }]);
    expect(await call(admin, 'select public.set_cricket_tournament_guest_viewing($1,true) enabled', [tournament])).toEqual([{ enabled: true }]);
    await grant(false);
    await expect(call(admin, 'select public.assign_tournament_scorer($1,$2)', [tournament, outsider])).rejects.toThrow('Only a tournament organiser');
  });
  it('lets a co-organiser remove an unused tournament entry', async () => {
    await grant();
    await call(admin, "insert into teams(id,tournament_id,name,short_name,color_hex) values($1,$2,'XI','XI','#123456')", [id(10), tournament]);
    await call(admin, 'select public.remove_owned_tournament_team($1,$2)', [tournament, id(10)]);
    expect((await db.query('select id from teams')).rows).toEqual([]);
  });
  it('preserves foreign-key cleanup when a reusable source team is deleted', async () => {
    await db.exec(`insert into teams(id,name,short_name,color_hex,entity_owner_id) values('${id(20)}','Club','XI','#123456','${outsider}');
      insert into teams(id,tournament_id,name,short_name,color_hex,source_team_id) values('${id(21)}','${tournament}','Entry','XI','#123456','${id(20)}');`);
    await db.transaction(async tx => {
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [outsider]);
      await tx.query('delete from teams where id=$1', [id(20)]);
    });
    expect((await db.query('select source_team_id from teams where id=$1', [id(21)])).rows).toEqual([{ source_team_id: null }]);
  });
  it('lets co-organisers create teams and fixture plans, then rejects them after revocation', async () => {
    await grant();
    for (const n of [10, 11]) await call(admin,
      "insert into teams(id,tournament_id,name,short_name,color_hex,entity_owner_id) values($1,$2,'XI','XI','#123456',$3)", [id(n), tournament, admin]);
    expect((await db.query('select distinct entity_owner_id from teams')).rows).toEqual([{ entity_owner_id: owner }]);
    await expect(call(admin, 'update teams set entity_owner_id=$1 where id=$2', [admin, id(10)])).rejects.toThrow('ownership and entry cannot be changed');
    const plan = { teamIds: [id(10), id(11)], stage: { id: id(12), type: 'GROUP', stage_order: 1, config: {} },
      groups: [{ id: id(13), name: 'Group A', team_ids: [id(10), id(11)] }],
      matches: [{ group_id: id(13), team_a_id: id(10), team_b_id: id(11), round: 1, round_id: 'R1', leg: 1, status: 'SCHEDULED' }] };
    await call(admin, 'select public.commit_owned_cricket_fixture_plan($1,$2)', [tournament, JSON.stringify(plan)]);
    expect((await db.query('select id from fixture_matches')).rows).toHaveLength(1);
    await grant(false);
    await expect(call(admin, 'select public.reset_owned_cricket_fixtures($1,false)', [tournament])).rejects.toThrow('Only a tournament organiser');
  });
  it('shares tournament media access and revokes write access to an organiser upload', async () => {
    await grant();
    const path = `${owner}/${tournament}/banner.jpg`;
    await call(admin, "insert into storage.objects values('tournament-media',$1,$2)", [path, admin]);
    expect(await call(owner, 'select name from storage.objects')).toEqual([{ name: path }]);
    await grant(false);
    expect(await call(admin, 'update storage.objects set name=name returning name')).toEqual([]);
    expect(await call(admin, 'delete from storage.objects returning name')).toEqual([]);
    expect(await call(owner, 'delete from storage.objects returning name')).toEqual([{ name: path }]);
  });
});
