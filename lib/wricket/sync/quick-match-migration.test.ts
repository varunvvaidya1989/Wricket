import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ANON, SERVICE, createStage1Db, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';
import { createQuickMatchAccountsHandler, createQuickMatchAccountStore } from '../../../supabase/functions/quick-match-accounts/handler.mjs';

/** Quick match end to end: real migrations and RLS, the real worker, a fake Auth admin API. */
const id = (n: number) => `00000000-0000-4000-8000-${(0x9000 + n).toString(16).padStart(12, '0')}`;
const organiser = id(1), other = id(2), known = id(3), contactOnly = id(4), contactTwin = id(5);
const A = id(10), B = id(11);
const SECRET = 's'.repeat(40);
const persona = (account: string): Persona => ({ name: account, account, role: 'authenticated' });
let db: PGlite;
const logs: string[] = [];
const as = <T extends Record<string, unknown>>(account: string, sql: string, params: unknown[] = []) => runAs<T>(db, persona(account), sql, params);
const rows = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

type P = { name: string; phone?: string | null };
const save = async (team: string, name: string, players: P[], account = organiser) =>
  (await as<{ r: { player_ids: string[] } }>(account, 'select public.save_quick_match_team($1,$2,$3,$4,$5::jsonb) r',
    [team, name, 'TT', '#B8F34A', JSON.stringify(players)]))[0].r.player_ids;

const typedTeam = (teamId: string, name: string, players: P[]) => ({
  team_id: teamId,
  name,
  short_name: 'TT',
  color_hex: '#B8F34A',
  players,
});
const saveTeams = async (teams: ReturnType<typeof typedTeam>[], account = organiser) =>
  (await as<{ r: Record<string, string[]> }>(account, 'select public.save_quick_match_teams($1::jsonb) r', [JSON.stringify(teams)]))[0].r;

const start = async (a: string[], b: string[], teams = [A, B], quickMatch = false) => {
  const rules = { playersPerSide: a.length, oversPerInnings: 2, ...(quickMatch && { quickMatch: { teamAPlayers: a.length, teamBPlayers: b.length } }) };
  const [{ m }] = await as<{ m: string }>(organiser, "select public.create_owned_match_idempotent(gen_random_uuid(),null,$1,$2,'TURF',$3::jsonb) m", [...teams, JSON.stringify(rules)]);
  const xi = (ids: string[]) => JSON.stringify(ids.map((player_id, i) => ({ player_id, batting_order: i + 1, is_captain: i === 0, is_keeper: false })));
  await as(organiser, "select public.start_match_setup($1,$2::jsonb,$3::jsonb,$4,'BAT')", [m, xi(a), xi(b), teams[0]]);
  return m;
};

const client = {
  rpc: async (name: string, args: Record<string, unknown>) => {
    const keys = Object.keys(args);
    try {
      const sql = name === 'claim_quick_match_contacts'
        ? 'select * from public.claim_quick_match_contacts(p_limit => $1)'
        : `select public.${name}(${keys.map((key, i) => `${key} => $${i + 1}`).join(',')}) value`;
      const data = await runAs<Record<string, unknown>>(db, SERVICE, sql, Object.values(args));
      return { data: name === 'claim_quick_match_contacts' ? data : data[0]?.value, error: null };
    } catch (error) { return { data: null, error }; }
  },
  auth: { admin: { createUser: async (input: { phone: string; user_metadata: object; app_metadata: object }): Promise<{ error: { code: string } | null }> => {
    await db.query('insert into auth.users(phone,phone_confirmed_at,raw_user_meta_data,raw_app_meta_data) values($1,now(),$2,$3)',
      [input.phone.slice(1), input.user_metadata, input.app_metadata]);
    return { error: null };
  } } },
};
const work = async () => {
  const handler = createQuickMatchAccountsHandler({ store: createQuickMatchAccountStore(client), secret: SECRET, log: (event, fields) => logs.push(event + JSON.stringify(fields)) });
  return (await handler(new Request('https://x.test', { method: 'POST', headers: { authorization: `Bearer ${SECRET}` } }))).json();
};
const contact = async (phone: string) => (await rows<{ status: string; account_id: string; link_basis: string }>(
  'select status,account_id,link_basis from app_private.quick_match_contacts where phone=$1', [phone]))[0];

describe('quick match', () => {
  beforeAll(async () => { db = await createStage1Db(); }, 120000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    logs.length = 0;
    await db.exec(`set client_min_messages = error; truncate auth.users, public.profiles, public.teams, public.players, public.matches cascade;
      insert into public.sports(code,name,availability_status,app_route) values('CRICKET','Cricket','AVAILABLE','/wricket') on conflict (code) do nothing;
      insert into auth.users(id,email,phone,phone_confirmed_at) values
        ('${organiser}','o@x.test',null,null),('${other}','x@x.test',null,null),('${known}','k@x.test','919876500001',now()),
        ('${contactOnly}','c@x.test',null,null),('${contactTwin}','t@x.test',null,null);
      insert into public.profiles(id,display_name) values('${organiser}','Organiser'),('${other}','Other'),('${known}','Rahul Sharma'),
        ('${contactOnly}','Meera Iyer'),('${contactTwin}','Kiran Iyer');
      insert into public.players(profile_id,display_name) values('${known}','Rahul Sharma');
      insert into public.account_details(account_id,contact_phone,completed_at) values('${contactOnly}','+919876500002',now());`);
  });

  it('starts scoring without any player account, and does nothing with numbers before that', async () => {
    const teams = [
      typedTeam(A, 'Alpha', [{ name: 'Asha', phone: '+919876500009' }, { name: 'NoPhone' }]),
      typedTeam(B, 'Beta', [{ name: 'Ravi' }, { name: 'Dev' }]),
    ];
    const saved = await saveTeams(teams);
    expect(await saveTeams(teams)).toEqual(saved);
    expect(await rows('select display_name from public.players where id=$1', [saved[B][0]])).toEqual([{ display_name: 'Ravi' }]);
    expect(await work()).toMatchObject({ checked: 0 });
    const match = await start(saved[A], saved[B], [A, B], true);
    expect(await rows('select status from public.matches where id=$1', [match])).toEqual([{ status: 'IN_PROGRESS' }]);
    expect(await contact('+919876500009')).toMatchObject({ status: 'PENDING' });
  });

  it('rolls back both new teams and updates when a batch is invalid', async () => {
    const players = [{ name: 'Asha', phone: '+919876500009' }];
    const first = typedTeam(A, 'Alpha', players);
    const second = typedTeam(B, 'Beta', [{ name: 'Ravi' }]);
    await expect(saveTeams([first, { ...second, players }])).rejects.toThrow('different mobile number');
    expect(await rows('select id from public.teams')).toEqual([]);
    expect(await contact('+919876500009')).toBeUndefined();

    const saved = await saveTeams([first]);
    await expect(saveTeams([{ ...first, name: 'Changed' }, { ...second, players: [] }])).rejects.toThrow('Add at least one');
    await expect(saveTeams([first, first])).rejects.toThrow('different teams');
    expect(await rows('select name from public.teams')).toEqual([{ name: 'Alpha' }]);
    expect(await rows('select player_id from public.team_players')).toEqual([{ player_id: saved[A][0] }]);
  });

  it('starts an unequal Quick Match only when both sides field at least two players', async () => {
    const saved = await saveTeams([
      typedTeam(A, 'Alpha', [{ name: 'Fin' }, { name: 'Jo' }]),
      typedTeam(B, 'Beta', Array.from({ length: 32 }, (_, index) => ({ name: `Player ${index + 1}` }))),
    ]);
    await expect(start(saved[A], saved[B])).rejects.toThrow('exactly 2 players');
    await expect(start(saved[A].slice(0, 1), saved[B], [A, B], true)).rejects.toThrow('at least two players per team');
    await expect(start(saved[A], saved[B].slice(0, 1), [A, B], true)).rejects.toThrow('at least two players per team');

    const matchId = await start(saved[A], saved[B], [A, B], true);
    expect(await rows(
      'select team_id, count(*)::int as players from public.match_xis where match_id=$1 group by team_id order by team_id',
      [matchId],
    )).toEqual([{ team_id: A, players: 2 }, { team_id: B, players: 32 }]);
  });

  it('links a verified account, keeps its earlier player and saves the different name as an alias', async () => {
    const a = await save(A, 'Alpha', [{ name: 'Chintu', phone: '+919876500001' }]);
    const match = await start(a, await save(B, 'Beta', [{ name: 'Ravi' }]));
    expect(await work()).toMatchObject({ linked: 1, created: 0, failed: 0 });
    expect(await contact('+919876500001')).toMatchObject({ status: 'LINKED', account_id: known, link_basis: 'VERIFIED' });
    const links = await as<{ player_id: string; is_primary: boolean }>(known, 'select player_id,is_primary from public.player_account_links order by is_primary desc');
    expect(links).toHaveLength(2);
    expect(links[1]).toEqual({ player_id: a[0], is_primary: false });
    expect(await as(known, 'select app_private.can_access_standalone_match($1) as participant', [match])).toEqual([{ participant: true }]);
    expect(await as(known, 'select player_id from public.match_xis where match_id=$1 and player_id=$2', [match, a[0]])).toHaveLength(1);
    expect(await as(known, 'select alias from public.account_aliases')).toEqual([{ alias: 'Chintu' }]);
    expect(await as(organiser, 'select alias from public.account_aliases')).toEqual([]);
    expect(await rows('select display_name from public.profiles where id=$1', [known])).toEqual([{ display_name: 'Rahul Sharma' }]);
  });

  it('creates a ready-to-use account for a new number, once, and reuses it in the next match', async () => {
    const a = await save(A, 'Alpha', [{ name: 'New Player', phone: '+919876500007' }]);
    await start(a, await save(B, 'Beta', [{ name: 'Ravi' }]));
    expect(await work()).toMatchObject({ created: 1, linked: 1, failed: 0 });
    expect(await work()).toMatchObject({ checked: 0 });
    const { account_id: account, link_basis } = await contact('+919876500007');
    expect(link_basis).toBe('CREATED');
    expect(await as(account, 'select display_name,onboarding_status from public.profiles where id=$1', [account])).toEqual([{ display_name: 'New Player', onboarding_status: 'COMPLETED' }]);
    expect(await as(account, 'select access_status,is_primary from public.account_sports')).toEqual([{ access_status: 'ACTIVE', is_primary: true }]);
    expect(await rows('select profile_id from public.players where id=$1', [a[0]])).toEqual([{ profile_id: account }]);
    const C = id(12), D = id(13);
    const c = await save(C, 'Gamma', [{ name: 'NP', phone: '+919876500007' }]);
    expect(c).toEqual(a);
    const match = await start(c, await save(D, 'Delta', [{ name: 'Sam' }]), [C, D]);
    expect(await as(account, 'select 1 from public.match_xis where match_id=$1 and player_id=$2', [match, c[0]])).toHaveLength(1);
    expect(await as(account, 'select alias from public.account_aliases')).toEqual([{ alias: 'NP' }]);
    expect(await rows('select display_name from public.players where id=$1', [a[0]])).toEqual([{ display_name: 'New Player' }]);
  });

  it('links an account that only lists the number, until someone verifies it', async () => {
    const a = await save(A, 'Alpha', [{ name: 'Meera', phone: '+919876500002' }]);
    const match = await start(a, await save(B, 'Beta', [{ name: 'Ravi' }]));
    await work();
    expect(await contact('+919876500002')).toMatchObject({ account_id: contactOnly, link_basis: 'CONTACT' });
    const participant = 'select app_private.can_access_standalone_match($1) as participant';
    expect(await as(contactOnly, participant, [match])).toEqual([{ participant: true }]);
    await db.query("update auth.users set phone='919876500002',phone_confirmed_at=now() where id=$1", [other]);
    await db.exec("create schema if not exists vault; create table if not exists vault.decrypted_secrets(name text,decrypted_secret text); select app_private.request_quick_match_accounts()");
    expect(await work()).toMatchObject({ linked: 1 });
    expect(await contact('+919876500002')).toMatchObject({ account_id: other, link_basis: 'VERIFIED' });
    expect(await rows('select account_id from public.player_account_links where player_id=$1', [a[0]])).toEqual([{ account_id: other }]);
    expect(await as(other, participant, [match])).toEqual([{ participant: true }]);
    expect(await as(contactOnly, participant, [match])).toEqual([{ participant: false }]);
    expect(await as(contactOnly, 'select player_id from public.player_account_links')).toEqual([]);
  });

  it('does not guess when several accounts list one number, unless a name matches', async () => {
    await db.exec(`insert into public.account_details(account_id,contact_phone,completed_at) values('${contactTwin}','+919876500002',now())`);
    const a = await save(A, 'Alpha', [{ name: 'Someone', phone: '+919876500002' }]);
    await start(a, await save(B, 'Beta', [{ name: 'Ravi' }]));
    expect(await work()).toMatchObject({ waiting: 1, created: 0 });
    await db.exec("update app_private.quick_match_contacts set status='PENDING', display_name=' kiran  IYER '");
    expect(await work()).toMatchObject({ linked: 1 });
    expect((await contact('+919876500002')).account_id).toBe(contactTwin);
  });

  it('lets only the organiser edit a team before it plays and forgets removed numbers', async () => {
    const first = await save(A, 'Alpha', [{ name: 'Asha', phone: '+919876500009' }, { name: 'Dev' }]);
    const again = await save(A, 'Alpha Two', [{ name: 'Dev' }, { name: 'Asha K', phone: '+919876500008' }]);
    expect(again[0]).toBe(first[1]);
    expect(await contact('+919876500009')).toBeUndefined();
    expect(await rows('select player_id from public.team_players where team_id=$1', [A])).toHaveLength(2);
    await expect(save(A, 'Stolen', [{ name: 'X' }], other)).rejects.toThrow('cannot change this team');
    await start(again, await save(B, 'Beta', [{ name: 'R' }, { name: 'S' }]));
    await expect(save(A, 'Late', [{ name: 'X' }])).rejects.toThrow('already started');
    await expect(save(id(14), 'Dup', [{ name: 'X', phone: '+919876500003' }, { name: 'Y', phone: '+919876500003' }])).rejects.toThrow('different mobile number');
    await expect(save(id(14), 'Bad', [{ name: 'X', phone: '+14155550123' }])).rejects.toThrow('valid Indian mobile');
  });

  it('keeps numbers and worker functions away from clients, and phone sign-up closed', async () => {
    const a = await save(A, 'Alpha', [{ name: 'Asha', phone: '+919876500009' }]);
    await expect(as(organiser, 'select * from app_private.quick_match_contacts')).rejects.toThrow('permission denied');
    for (const call of ['public.claim_quick_match_contacts(5)', `public.resolve_quick_match_contact('${A}')`, `public.fail_quick_match_contact('${A}','x')`]) {
      await expect(as(organiser, `select ${call}`)).rejects.toThrow('permission denied');
    }
    await expect(runAs(db, ANON, "select public.save_quick_match_team($1,'A','A','#000000','[]')", [A])).rejects.toThrow('permission denied');
    await expect(runAs(db, ANON, 'select public.save_quick_match_teams($1::jsonb)', [JSON.stringify([typedTeam(A, 'Alpha', [{ name: 'Asha' }])])])).rejects.toThrow('permission denied');
    await start(a, await save(B, 'Beta', [{ name: 'Ravi' }]));
    await runAs(db, SERVICE, 'select * from public.claim_quick_match_contacts(5)');
    expect(await contact('+919876500009')).toMatchObject({ status: 'PROCESSING' });
    const hook = await rows<{ r: { error?: unknown } }>("select app_private.guard_sportstage_signup('{\"user\":{\"phone\":\"919876500009\"}}') r");
    expect(hook[0].r.error).toBeTruthy();
  });

  it('retries failures without logging personal data', async () => {
    await start(await save(A, 'Alpha', [{ name: 'Secret Name', phone: '+919876500007' }]), await save(B, 'Beta', [{ name: 'Ravi' }]));
    const original = client.auth.admin.createUser;
    client.auth.admin.createUser = async () => ({ error: { code: 'over_request_rate_limit' } });
    try { expect(await work()).toMatchObject({ failed: 1 }); } finally { client.auth.admin.createUser = original; }
    expect(await contact('+919876500007')).toMatchObject({ status: 'PENDING' });
    expect(logs.join()).toContain('over_request_rate_limit');
    expect(logs.join()).not.toMatch(/Secret|98765/);
    await db.exec("update app_private.quick_match_contacts set next_attempt_at = now()");
    expect(await work()).toMatchObject({ created: 1, linked: 1 });
  });

  it('rejects callers without the worker secret', async () => {
    const handler = createQuickMatchAccountsHandler({ store: createQuickMatchAccountStore(client), secret: SECRET });
    expect((await handler(new Request('https://x.test', { method: 'POST' }))).status).toBe(401);
    expect((await createQuickMatchAccountsHandler({ store: null, secret: null })(new Request('https://x.test', { method: 'POST' }))).status).toBe(503);
  });
});
