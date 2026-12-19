import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ANON, applyMigrations, createDbBefore, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';
import { identityName, toImportPhone } from '@/lib/wricket/registrationImport/details';

// 20261219090000_tournament_player_import.sql on top of production-like rows (PGlite).
const MIGRATION = '20261219090000_tournament_player_import.sql';
const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
const user = (name: string, suffix: string): Persona => ({ name, account: id(suffix), role: 'authenticated' });

const OWNER = user('owner', 'a1');
const ADMIN = user('admin', 'a2');
const STRANGER = user('stranger', 'a3');
const CLAIMER = user('claimer', 'a4'); // verified phone, no player yet
const VETERAN = user('veteran', 'a5'); // verified phone, already has a player
const UNVERIFIED = user('unverified', 'a6');
const GUARDIAN = user('guardian', 'a7');
const POOL = id('b1');
const FEE_POOL = id('b2');
const TEAMS_MODE = id('b3');
const TEAM = id('c1');
const OTHER_TEAM = id('c2');
const VETERAN_PLAYER = id('d5');

interface ImportResult { batchId: string; imported: number; skipped: { row: number; reason: string }[] }
interface Row { name: string; role?: string; phone: string; email?: string; row?: number }

let db: PGlite;

async function importRows(rows: Row[], who = OWNER, tournament = POOL, source = 'SIMPLE', template: string | null = null) {
  const payload = rows.map(row => ({ role: 'BAT', ...row }));
  const [result] = await runAs<{ r: ImportResult }>(db, who,
    'select public.import_tournament_players($1, $2::jsonb, $3, $4, $5) as r',
    [tournament, JSON.stringify(payload), source, template, 'players.xlsx']);
  return result.r;
}

async function registration(name: string, tournament = POOL) {
  const { rows } = await db.query<Record<string, unknown> & { id: string; player_id: string }>(
    `select r.* from public.tournament_player_registrations r join public.players p on p.id = r.player_id
     where p.display_name = $1 and r.tournament_id = $2`, [name, tournament]);
  return rows[0];
}

const call = (who: Persona, sql: string, params: unknown[]) => runAs(db, who, sql, params);
const allocate = (reg: string, team: string | null, who = OWNER) =>
  call(who, 'select public.allocate_tournament_player($1, $2, true, false)', [reg, team]);
const backOut = (reg: string, who = OWNER) => call(who, 'select public.back_out_tournament_player($1, $2)', [reg, 'Injured']);
const reinstate = (reg: string) => call(OWNER, 'select public.reinstate_tournament_player($1)', [reg]);
const replaceWith = (out: string, incoming: string) => call(OWNER, 'select public.replace_tournament_player($1, $2)', [out, incoming]);
const claim = (who: Persona, reg: string) => call(who, 'select public.claim_imported_registration($1)', [reg]);
const roster = async (team = TEAM) => (await db.query<{ name: string }>(
  'select p.display_name as name from public.team_players t join public.players p on p.id = t.player_id where team_id = $1 order by 1',
  [team])).rows.map(row => row.name);
const events = async (reg: string) => (await db.query<{ kind: string }>(
  'select kind from public.tournament_registration_events where registration_id = $1', [reg])).rows.map(row => row.kind).sort();
const startMatch = () => db.query(`insert into public.matches(tournament_id, team_a_id, team_b_id, format, status, created_by)
  values ($1, $2, $3, 'T20', 'IN_PROGRESS', $4)`, [POOL, TEAM, OTHER_TEAM, OWNER.account]);

beforeAll(async () => {
  const before = await createDbBefore(MIGRATION);
  db = before.db;
  await db.exec(`
    insert into auth.users(id, phone, phone_confirmed_at) values
      ('${OWNER.account}', null, null), ('${ADMIN.account}', null, null), ('${STRANGER.account}', '919000000009', now()),
      ('${CLAIMER.account}', '919876500001', now()), ('${VETERAN.account}', '919876500002', now()),
      ('${UNVERIFIED.account}', '919876500003', null), ('${GUARDIAN.account}', null, null);
    insert into public.profiles(id, display_name) select id, 'User ' || right(id::text, 2) from auth.users
      on conflict (id) do update set display_name = excluded.display_name;
    insert into public.tournaments(id, name, format, start_date, created_by, visibility, guest_viewing, players_per_team, settings) values
      ('${POOL}', 'Pool Cup', 'T20', '2027-01-10', '${OWNER.account}', 'PUBLIC', true, 2, '{"entryMode":"PLAYER_POOL"}'),
      ('${FEE_POOL}', 'Fee Cup', 'T20', '2027-01-10', '${OWNER.account}', 'PUBLIC', false, 11, '{"entryMode":"PLAYER_POOL"}'),
      ('${TEAMS_MODE}', 'Teams Cup', 'T20', '2027-01-10', '${OWNER.account}', 'PUBLIC', false, 11, '{"entryMode":"EXISTING_TEAMS"}');
    update public.tournament_registration_settings set published_at = now(), registration_open = true;
    update public.tournament_registration_settings set fee_required = true, fee_label = 'Rs 500' where tournament_id = '${FEE_POOL}';
    insert into public.tournament_members(tournament_id, account_id, role, status) values ('${POOL}', '${ADMIN.account}', 'ADMIN', 'ACTIVE');
    insert into public.teams(id, tournament_id, name, short_name, color_hex) values
      ('${TEAM}', '${POOL}', 'Alpha', 'ALP', '#112233'), ('${OTHER_TEAM}', '${POOL}', 'Beta', 'BET', '#445566');
    insert into public.players(id, profile_id, display_name) values
      ('${VETERAN_PLAYER}', '${VETERAN.account}', 'Veteran'), ('${id('d1')}', null, 'Sibling  One'), ('${id('d2')}', null, 'Sibling Two');
    insert into public.tournament_player_registrations(tournament_id, account_id, player_id, playing_role, contact_phone, status,
      payment_status, payment_required, guardian_managed) values
      ('${POOL}', '${GUARDIAN.account}', '${id('d1')}', 'BAT', '98765 00099', 'APPROVED', 'NOT_REQUIRED', false, true),
      ('${POOL}', '${GUARDIAN.account}', '${id('d2')}', 'BAT', '98765 00099', 'APPROVED', 'NOT_REQUIRED', false, true);
  `);
  await applyMigrations(db, before.remaining);
}, 120_000);

afterAll(async () => { await db?.close(); });

beforeEach(async () => {
  await db.exec(`
    delete from public.matches;
    delete from public.team_players;
    delete from public.team_account_members;
    delete from public.tournament_player_registrations where not guardian_managed;
    delete from public.tournament_player_import_batches;
    delete from public.players where id not in ('${VETERAN_PLAYER}', '${id('d1')}', '${id('d2')}');
  `);
});

describe('existing registrations', () => {
  it('backfills phone and identity and keeps guardian siblings on one phone', async () => {
    const { rows } = await db.query('select contact_phone_e164, identity_name, source from public.tournament_player_registrations order by 2');
    expect(rows).toEqual([
      { contact_phone_e164: '+919876500099', identity_name: 'sibling one', source: 'SELF' },
      { contact_phone_e164: '+919876500099', identity_name: 'sibling two', source: 'SELF' },
    ]);
  });
});

describe('import', () => {
  it('normalises phones and names the same way as the app', async () => {
    const phones = ['9876543210', '98765 43210', '09876543210', '919876543210', '+91-98765-43210', '+1 (202) 555-0123',
      '12025550123', '5876543210', '+0123456789', '12345', '98+76543210', ''];
    const names = ['Amit', '  AMIT   Shah ', 'José', 'अमित शाह', 'a\tb'];
    const phoneRows = (await db.query<{ v: string | null }>(
      'select app_private.registration_phone_e164(v) as v from unnest($1::text[]) with ordinality t(v, n) order by n', [phones])).rows;
    const nameRows = (await db.query<{ v: string }>(
      'select app_private.registration_identity_name(v) as v from unnest($1::text[]) with ordinality t(v, n) order by n', [names])).rows;
    expect(phones.map(toImportPhone)).toEqual(phoneRows.map(row => row.v));
    expect(names.map(identityName)).toEqual(nameRows.map(row => row.v));
  });

  it('creates approved, account-free registrations and records the batch', async () => {
    const result = await importRows([{ name: ' Amit   Shah ', phone: '9876500001', email: 'Amit@Example.com' }, { name: 'Jo', phone: '+12025550123', role: 'WK' }], ADMIN);
    expect(result).toMatchObject({ imported: 2, skipped: [] });
    const amit = await registration('Amit Shah');
    expect(amit).toMatchObject({ account_id: null, status: 'APPROVED', source: 'IMPORT', contact_phone_e164: '+919876500001',
      contact_email: 'amit@example.com', payment_status: 'NOT_REQUIRED', import_batch_id: result.batchId, reviewed_by: ADMIN.account });
    expect(await events(amit.id)).toEqual(['IMPORTED']);
    expect(await runAs(db, ADMIN, 'select submitted_count, imported_count, skipped_count from public.tournament_player_import_batches'))
      .toEqual([{ submitted_count: 2, imported_count: 2, skipped_count: 0 }]);
    expect(await runAs(db, STRANGER, 'select id from public.tournament_player_import_batches')).toEqual([]);
  });

  it('rejects strangers, signed-out users and team-entry tournaments', async () => {
    await expect(importRows([{ name: 'Amit', phone: '9876500001' }], STRANGER)).rejects.toThrow('Only a tournament organiser');
    await expect(importRows([{ name: 'Amit', phone: '9876500001' }], ANON)).rejects.toThrow('permission denied');
    await expect(importRows([{ name: 'Amit', phone: '9876500001' }], OWNER, TEAMS_MODE)).rejects.toThrow('player pool');
  });

  it('rejects a template from another tournament and oversized or empty files', async () => {
    const row = { name: 'Amit', phone: '9876500001' };
    await expect(importRows([row], OWNER, POOL, 'TEMPLATE', FEE_POOL)).rejects.toThrow('another tournament');
    await expect(importRows([row], OWNER, POOL, 'TEMPLATE')).rejects.toThrow('another tournament');
    expect((await importRows([row], OWNER, POOL, 'TEMPLATE', POOL)).imported).toBe(1);
    await expect(importRows([])).rejects.toThrow('no players');
    await expect(importRows(Array.from({ length: 501 }, () => row))).rejects.toThrow('at most 500');
  });

  it('skips invalid rows and repeats, but allows a shared phone with another name', async () => {
    const result = await importRows([
      { row: 2, name: 'Amit', phone: '9876500001' },
      { row: 3, name: ' AMIT ', phone: '+91 98765 00001' },
      { row: 4, name: 'Brother', phone: '9876500001' },
      { row: 5, name: 'X', phone: '9876500004' },
      { row: 6, name: 'Bad role', phone: '9876500004', role: 'COACH' },
      { row: 7, name: 'Bad phone', phone: '12345' },
      { row: 8, name: 'Bad email', phone: '9876500004', email: 'nope' },
    ]);
    expect(result.imported).toBe(2);
    expect(result.skipped).toEqual([
      { row: 3, reason: 'DUPLICATE_IN_FILE' }, { row: 5, reason: 'INVALID_NAME' }, { row: 6, reason: 'INVALID_ROLE' },
      { row: 7, reason: 'INVALID_PHONE' }, { row: 8, reason: 'INVALID_EMAIL' },
    ]);
    expect((await importRows([{ row: 2, name: 'amit', phone: '09876500001' }])).skipped).toEqual([{ row: 2, reason: 'ALREADY_REGISTERED' }]);
  });

  it('starts payment as pending when the tournament has a fee', async () => {
    await importRows([{ name: 'Amit', phone: '9876500001' }], OWNER, FEE_POOL);
    expect(await registration('Amit', FEE_POOL)).toMatchObject({ payment_required: true, payment_status: 'PENDING' });
  });

  it('gives template data to organisers only', async () => {
    await importRows([{ name: 'Amit', phone: '9876500001' }]);
    const [{ t }] = await runAs<{ t: { tournament: { id: string }; players: { name: string }[] } }>(db, ADMIN,
      'select public.get_tournament_import_template($1) as t', [POOL]);
    expect(t.tournament.id).toBe(POOL);
    expect(t.players.map(player => player.name)).toEqual(['Amit', 'Sibling  One', 'Sibling Two']);
    await expect(call(STRANGER, 'select public.get_tournament_import_template($1)', [POOL])).rejects.toThrow('organiser');
  });

  it('keeps contact details out of rows strangers and guests can read', async () => {
    await importRows([{ name: 'Amit', phone: '9876500001', email: 'amit@example.com' }]);
    expect(await runAs(db, STRANGER, 'select id from public.tournament_player_registrations')).toEqual([]);
    const listed = await runAs(db, STRANGER, 'select * from public.list_registered_tournament_players($1)', [POOL]);
    const guest = await runAs(db, ANON, 'select public.get_guest_cricket_tournament_workspace($1) as w', [POOL]);
    for (const output of [JSON.stringify(listed), JSON.stringify(guest)]) {
      expect(output).toContain('Amit');
      expect(output).not.toMatch(/9876500001|amit@example/);
    }
  });

  it('lets organisers edit an unclaimed import without creating a duplicate', async () => {
    await importRows([{ name: 'Amit', phone: '9876500001' }, { name: 'Ravi', phone: '9876500001' }]);
    const { id: ravi } = await registration('Ravi');
    const edit = (name: string, who = OWNER) => call(who, 'select public.update_imported_player_registration($1, $2, $3, $4)', [ravi, name, 'AR', '9876500001']);
    await expect(edit('amit')).rejects.toThrow('already registered');
    await expect(edit('Ravi K', STRANGER)).rejects.toThrow('organiser');
    await edit('Ravi K');
    expect(await registration('Ravi K')).toMatchObject({ id: ravi, playing_role: 'AR', identity_name: 'ravi k' });
  });
});

describe('register once', () => {
  it('blocks self-registration for a person who was already imported', async () => {
    await importRows([{ name: 'User a4', phone: '9876500001' }]);
    await expect(call(CLAIMER, "select public.submit_tournament_player_form($1, 'BAT', '98765 00001', '')", [POOL]))
      .rejects.toThrow('already registered');
  });

  it('counts rejected and backed-out registrations', async () => {
    await importRows([{ name: 'Amit', phone: '9876500001' }, { name: 'Ravi', phone: '9876500002' }]);
    await backOut((await registration('Amit')).id);
    await call(OWNER, "select public.review_tournament_player_registration($1, 'REJECTED', null)", [(await registration('Ravi')).id]);
    expect((await importRows([{ row: 2, name: 'Amit', phone: '9876500001' }, { row: 3, name: 'Ravi', phone: '9876500002' }])).skipped)
      .toEqual([{ row: 2, reason: 'BACKED_OUT' }, { row: 3, reason: 'ALREADY_REGISTERED' }]);
  });
});

describe('backout, reinstate and replacement', () => {
  let amit: string;
  let ravi: string;
  beforeEach(async () => {
    await importRows([{ name: 'Amit', phone: '9876500011' }, { name: 'Ravi', phone: '9876500012' }, { name: 'Dev', phone: '9876500013' }]);
    amit = (await registration('Amit')).id;
    ravi = (await registration('Ravi')).id;
    await allocate(amit, TEAM);
    await allocate((await registration('Dev')).id, TEAM); // squad of 2 is now full
  });
  const slotTeam = async (reg: string) => (await db.query<{ team_id: string }>(
    'select team_id from public.tournament_player_allocations where registration_id = $1', [reg])).rows[0]?.team_id;

  it('keeps a vacant slot and can reinstate into it', async () => {
    await backOut(amit, ADMIN);
    expect(await roster()).toEqual(['Dev']);
    expect(await slotTeam(amit)).toBe(TEAM);
    expect(await registration('Amit')).toMatchObject({ status: 'BACKED_OUT', backout_reason: 'Injured', backed_out_by: ADMIN.account });
    await expect(call(OWNER, "select public.review_tournament_player_registration($1, 'APPROVED', null)", [amit])).rejects.toThrow('cannot be reviewed');
    await reinstate(amit);
    expect(await roster()).toEqual(['Amit', 'Dev']);
    expect(await events(amit)).toEqual(['BACKED_OUT', 'IMPORTED', 'REINSTATED']);
  });

  it('only lets organisers back a player out, and not the captain', async () => {
    await expect(backOut(amit, STRANGER)).rejects.toThrow('organiser');
    await db.query('update public.team_players set is_captain = true where team_id = $1 and player_id = $2', [TEAM, (await registration('Amit')).player_id]);
    await expect(backOut(amit)).rejects.toThrow('another captain');
  });

  it('replaces with a pool player exactly once and then closes reinstatement', async () => {
    await expect(replaceWith(amit, ravi)).rejects.toThrow('backed-out');
    await backOut(amit);
    await replaceWith(amit, ravi);
    expect(await roster()).toEqual(['Dev', 'Ravi']);
    expect(await slotTeam(amit)).toBeUndefined();
    expect(await registration('Ravi')).toMatchObject({ replaces_registration_id: amit });
    await expect(reinstate(amit)).rejects.toThrow('already been replaced');
    await expect(replaceWith(amit, ravi)).rejects.toThrow('already been replaced');
  });

  it('replaces with a new player and applies register-once to them', async () => {
    await backOut(amit);
    const add = (name: string, phone: string) => call(OWNER,
      "select public.replace_tournament_player($1, null, $2, 'BOWL', $3)", [amit, name, phone]);
    await expect(add('Ravi', '9876500012')).rejects.toThrow('already registered');
    await expect(add('New Guy', '123')).rejects.toThrow('valid phone');
    await add('New Guy', '9876500014');
    expect(await roster()).toEqual(['Dev', 'New Guy']);
  });

  it('refuses allocated or backed-out players as replacements', async () => {
    await backOut(amit);
    await expect(replaceWith(amit, (await registration('Dev')).id)).rejects.toThrow('without a team');
    await backOut(ravi);
    await expect(replaceWith(amit, ravi)).rejects.toThrow('without a team');
  });

  it('locks replacements once the team has played, but still allows a backout', async () => {
    await startMatch();
    await backOut(amit);
    await expect(replaceWith(amit, ravi)).rejects.toThrow('first match');
  });
});

describe('claim', () => {
  const claimable = (who: Persona) => runAs<{ player_name: string }>(db, who, 'select * from public.list_my_claimable_registrations()');

  it('links the imported player to an account without a player', async () => {
    await importRows([{ name: 'Amit', phone: '9876500001' }, { name: 'Brother', phone: '9876500001' }]);
    const amit = await registration('Amit');
    await allocate(amit.id, TEAM);
    expect((await claimable(CLAIMER)).map(row => row.player_name)).toEqual(['Amit', 'Brother']);
    await claim(CLAIMER, amit.id);
    expect(await registration('Amit')).toMatchObject({ account_id: CLAIMER.account, player_id: amit.player_id });
    expect((await db.query('select account_id, player_id from public.team_account_members where team_id = $1', [TEAM])).rows)
      .toEqual([{ account_id: CLAIMER.account, player_id: amit.player_id }]);
    expect(await claimable(CLAIMER)).toEqual([]);
    await expect(claim(CLAIMER, (await registration('Brother')).id)).rejects.toThrow('already registered');
  });

  it('moves the slot to the existing player, even in a full squad', async () => {
    await importRows([{ name: 'Vet Import', phone: '9876500002' }, { name: 'Dev', phone: '9876500013' }]);
    const vet = await registration('Vet Import');
    await allocate(vet.id, TEAM);
    await allocate((await registration('Dev')).id, TEAM);
    await claim(VETERAN, vet.id);
    expect(await registration('Veteran')).toMatchObject({ id: vet.id, account_id: VETERAN.account, player_id: VETERAN_PLAYER });
    expect(await roster()).toEqual(['Dev', 'Veteran']);
    expect((await db.query('select player_id from public.tournament_player_allocations where registration_id = $1', [vet.id])).rows)
      .toEqual([{ player_id: VETERAN_PLAYER }]);
  });

  it('does not move match history between players', async () => {
    await importRows([{ name: 'Vet Import', phone: '9876500002' }]);
    const vet = await registration('Vet Import');
    await allocate(vet.id, TEAM);
    await startMatch();
    await expect(claim(VETERAN, vet.id)).rejects.toThrow('already played');
  });

  it('needs the matching, verified phone', async () => {
    await importRows([{ name: 'Amit', phone: '9876500001' }, { name: 'Una', phone: '9876500003' }]);
    await expect(claim(STRANGER, (await registration('Amit')).id)).rejects.toThrow('cannot be claimed');
    await expect(claim(UNVERIFIED, (await registration('Una')).id)).rejects.toThrow('Verify your phone');
    expect(await claimable(UNVERIFIED)).toEqual([]);
  });
});
