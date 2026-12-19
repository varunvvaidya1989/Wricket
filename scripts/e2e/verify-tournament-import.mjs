// Excel import, backouts, replacements, match start and claiming against a real local database.
// Usage: node scripts/e2e/verify-tournament-import.mjs <supabase workdir>   (app server: scripts/e2e/serve.mjs)
// The stack may use any port: app calls to 54321 are redirected to it, so no other stack is touched.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { createClient } from '@supabase/supabase-js';
import { chromium, expect } from '@playwright/test';
import * as XLSX from 'xlsx';

const workdir = process.argv[2];
if (!workdir) throw new Error('Pass the local Supabase workdir');
const { stdout } = await promisify(execFile)(process.execPath, ['node_modules/supabase/dist/supabase.js', 'status', '--workdir', workdir, '--output', 'json']);
const status = JSON.parse(stdout.slice(stdout.indexOf('{')));
const backend = new URL(status.API_URL);
assert.ok(['127.0.0.1', 'localhost'].includes(backend.hostname), 'Only a local stack may be used');
const APP = 'http://127.0.0.1:4173';
const shots = `${workdir}/../shots`;
await mkdir(shots, { recursive: true });

const options = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(backend.origin, status.SERVICE_ROLE_KEY, options);
const checked = async result => { const { data, error } = await result; if (error) throw new Error(error.message); return data; };
const run = randomUUID().slice(0, 8);
const password = `E2e!${randomBytes(18).toString('hex')}`;
const digits = String(parseInt(run.slice(0, 6), 16) % 1e6).padStart(6, '0');
const phone = index => `98${digits}${String(index).padStart(2, '0')}`;
const pass = text => console.info(`PASS ${text}`);

async function account(label, { verifiedPhone, player = true } = {}) {
  const email = `import-${run}-${label.toLowerCase().replace(/\W/g, '')}@example.test`;
  const { user } = await checked(admin.auth.admin.createUser({ email, password, email_confirm: true,
    ...(verifiedPhone && { phone: `+91${verifiedPhone}`, phone_confirm: true }) }));
  const client = createClient(backend.origin, status.PUBLISHABLE_KEY, options);
  await checked(client.auth.signInWithPassword({ email, password }));
  await checked(client.rpc('complete_my_account_details', { p_display_name: label, p_contact_email: email, p_contact_phone: `+91${verifiedPhone ?? phone(90)}`, p_sport_codes: ['CRICKET'], p_primary_sport_code: 'CRICKET' }));
  // Completing a profile creates the account's player; older accounts may not have one.
  const own = admin.from('players');
  const playerId = player ? (await checked(own.select('id').eq('profile_id', user.id).single())).id : null;
  if (!player) await checked(own.delete().eq('profile_id', user.id));
  return { id: user.id, email, label, client, playerId };
}

await checked(admin.from('sport_feature_flags').update({ enabled: true, rollout_percentage: 100 }).eq('feature_key', 'tournament_excel_import'));
const owner = await account('Owner');
const joined = await account('Self Joined');
const ravi = await account('Ravi K', { verifiedPhone: phone(2) });
const fresh = await account('Fresh Claimer', { verifiedPhone: phone(4), player: false });
const stranger = await account('Stranger');
const name = `Import Cup ${run}`;
const tournament = (await checked(admin.from('tournaments').insert({ name, created_by: owner.id, format: 'T20', visibility: 'PUBLIC',
  start_date: '2027-01-10', location: 'Test ground', planned_team_count: 2, players_per_team: 3, overs_per_match: 2, settings: { status: 'ACTIVE' } }).select('id').single())).id;
await checked(owner.client.rpc('configure_tournament_registration', { p_tournament_id: tournament, p_entry_mode: 'PLAYER_POOL', p_published: true,
  p_open: true, p_fee_required: false, p_fee_label: '', p_payment_instructions: '' }));
const teams = [];
for (const teamName of ['Pune Kings', 'Nashik Stars']) teams.push(await checked(admin.from('teams').insert({ tournament_id: tournament, name: teamName,
  short_name: teamName.slice(0, 2).toUpperCase(), color_hex: '#19AF74', entity_owner_id: owner.id }).select('id,name').single()));
const joinedId = await checked(joined.client.rpc('submit_tournament_player_form', { p_tournament_id: tournament, p_role: 'AR', p_phone: phone(1), p_note: '', p_answers: {} }));

const browser = await chromium.launch({ channel: process.env.WRICKET_E2E_CHROME_CHANNEL || 'chrome' });
const errors = [];
let page;
async function signIn(user) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', serviceWorkers: 'block', acceptDownloads: true });
  await context.routeWebSocket(/:54321\//, socket => socket.close());
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.port === '54321') { url.host = backend.host; return route.continue({ url: url.href }); }
    return ['127.0.0.1', 'localhost'].includes(url.hostname) || !url.protocol.startsWith('http') ? route.continue() : route.abort('blockedbyclient');
  });
  page = await context.newPage();
  page.setDefaultTimeout(45_000);
  page.on('pageerror', error => errors.push(`${user.label}: ${error.message}`));
  await page.goto(`${APP}/auth?returnTo=${encodeURIComponent('/wricket')}`, { timeout: 180_000 });
  await page.getByLabel('Email address', { exact: true }).fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await button('Sign in').click();
  await page.waitForURL(url => !url.pathname.startsWith('/auth'));
  return page;
}
const shown = locator => locator.filter({ visible: true });
const button = label => shown(page.getByRole('button', { name: label, exact: true }));
const text = (value, exact = true) => shown(page.getByText(value, { exact })).first();
const see = (value, exact) => expect(text(value, exact)).toBeVisible({ timeout: 30_000 });
const shot = label => page.screenshot({ path: `${shots}/${label}.png`, fullPage: true });
const workbook = rows => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return { name: 'players.xlsx', mimeType: 'application/octet-stream', buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) };
};
async function choose(label, file) {
  const chooser = page.waitForEvent('filechooser');
  await button(label).click();
  await (await chooser).setFiles(file);
}
async function registrations() {
  await page.goto(`${APP}/wricket/tournament/${tournament}?tab=settings`);
  await button('Registrations').click();
  await expect(button('Import players')).toBeVisible();
}
const rows = () => checked(admin.from('tournament_player_registrations').select('*,players!player_id(display_name)').eq('tournament_id', tournament));
const regOf = async playerName => (await rows()).find(row => row.players.display_name === playerName);
const roster = async team => (await checked(admin.from('team_players').select('player_id,players(display_name)').eq('team_id', team.id))).map(row => row.players.display_name).sort();
const allocate = async (playerName, team) => checked(owner.client.rpc('allocate_tournament_player', { p_registration_id: (await regOf(playerName)).id, p_team_id: team.id, p_captain_label: false, p_icon_label: false }));
const setup = () => page.goto(`${APP}/wricket/match/new?${new URLSearchParams({ tournamentId: tournament, teamAId: teams[0].id, teamBId: teams[1].id })}`);

try {
  await signIn(owner);

  // 1. Simple Excel
  await registrations();
  await button('Approve Self Joined').click();
  await expect(button('Allocate Self Joined')).toBeVisible();
  await button('Import players').click();
  const header = ['Name', 'Skill', 'Email', 'Phone'];
  const sheet = [header, ['Ravi Kumar', 'Bowler', 'ravi@example.test', Number(phone(2))], ['Ravi Younger', 'Batter', '', Number(phone(2))],
    ['Asha Rao', 'WK', '', phone(3)], ['Neel Das', 'All-rounder', '', phone(4)], ['Om Patil', 'Batter', '', phone(5)], ['Spare One', 'Bowler', '', phone(6)],
    ['Self Joined', 'AR', '', phone(1)], ['No Phone', 'AR', '', '']];
  await choose('Choose file', workbook(sheet));
  await shown(page.getByRole('radio', { name: 'Needs fixing, 1', exact: true })).waitFor();
  await shown(page.getByRole('radio', { name: 'Already registered, 1', exact: true })).waitFor();
  await button('Import 6 players').click();
  await see('6 players imported.');
  const imported = (await rows()).filter(row => row.source === 'IMPORT');
  assert.equal(imported.length, 6);
  assert.ok(imported.every(row => row.status === 'APPROVED' && row.account_id === null && /^\+91\d{10}$/.test(row.contact_phone_e164)));
  await button('Import another file').click();
  await choose('Choose file', workbook(sheet));
  await shown(page.getByRole('radio', { name: 'Already registered, 7', exact: true })).waitFor();
  assert.equal(await button('Import 6 players').count(), 0);
  pass('simple Excel: 6 saved, bad and existing rows held back, second import adds nobody');

  // 2. Template round trip
  await page.goto(`${APP}/wricket/tournament/${tournament}/import`);
  const waiting = page.waitForEvent('download');
  await button('Download template').click();
  const book = XLSX.read(await readFile(await (await waiting).path()));
  const players = XLSX.utils.sheet_to_json(book.Sheets.Players, { header: 1 });
  assert.equal(players.filter(row => row[0]).length, 8, 'header and seven registered players');
  assert.ok(book.SheetNames.some(sheetName => JSON.stringify(XLSX.utils.sheet_to_json(book.Sheets[sheetName], { header: 1 })).includes(name)));
  XLSX.utils.sheet_add_aoa(book.Sheets.Players, [['Template Player', 'Batter', '', phone(7)]], { origin: -1 });
  await choose('Choose file', { name: 'filled.xlsx', mimeType: 'application/octet-stream', buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) });
  await button('Import 1 player').click();
  await see('1 player imported.');
  assert.equal((await rows()).length, 8);
  pass('template: tournament details and 7 registered players filled in, new row imported');

  // 3. Edit
  await registrations();
  await button('Edit details for Om Patil').click();
  await shown(page.getByLabel('Player name')).fill('Om V Patil');
  await button('Save Om Patil').click();
  await expect(button('Edit details for Om V Patil')).toBeVisible();
  assert.equal((await regOf('Om V Patil')).identity_name, 'om v patil');
  await button('Edit details for Om V Patil').click();
  await shown(page.getByLabel('Player name')).fill('Ravi Kumar');
  await shown(page.getByLabel('Phone number', { exact: true })).fill(phone(2));
  await button('Save Om V Patil').click();
  await see('This player is already registered in this tournament');
  await shown(page.getByRole('button', { name: 'Cancel', exact: true })).click();
  pass('editing saves, and cannot turn a player into someone already registered');

  // 4. Teams, then a match set up on this device so it has saved squads
  for (const player of ['Ravi Kumar', 'Asha Rao', 'Self Joined']) await allocate(player, teams[0]);
  for (const player of ['Ravi Younger', 'Neel Das', 'Om V Patil']) await allocate(player, teams[1]);
  for (const [player, team] of [['Asha Rao', teams[0]], ['Neel Das', teams[1]]]) await checked(admin.from('team_players').update({ is_captain: true }).eq('team_id', team.id).eq('player_id', (await regOf(player)).player_id));
  await registrations();
  await setup();
  await button('Choose players').click();
  await see('Self Joined');
  await shot('1-squad-before');

  // 5. Backout, reinstate, replace
  await registrations();
  await button('Mark Asha Rao backed out').click();
  await button('Confirm backout for Asha Rao').click();
  await see('Assign another captain before this player backs out');
  await button('Keep player').click();
  await button('Mark Self Joined backed out').click();
  await shown(page.getByLabel('Reason (optional, not shown to players)')).fill('Injured');
  await button('Confirm backout for Self Joined').click();
  await see('Vacant place in Pune Kings');
  assert.deepEqual(await roster(teams[0]), ['Asha Rao', 'Ravi Kumar']);
  await button('Reinstate Self Joined').click();
  await expect(button('Mark Self Joined backed out')).toBeVisible();
  assert.deepEqual(await roster(teams[0]), ['Asha Rao', 'Ravi Kumar', 'Self Joined']);
  await button('Mark Self Joined backed out').click();
  await button('Confirm backout for Self Joined').click();
  await button('Replace Self Joined').click();
  await button('Choose Spare One, Bowler').click();
  await shot('2-replace');
  await button('Replace Self Joined with Spare One').click();
  await see('Replaced by Spare One');
  assert.deepEqual(await roster(teams[0]), ['Asha Rao', 'Ravi Kumar', 'Spare One']);
  await button('Mark Om V Patil backed out').click();
  await button('Confirm backout for Om V Patil').click();
  await button('Replace Om V Patil').click();
  await button('Add a new player instead').click();
  await shown(page.getByLabel('Player name')).fill('Late Entry');
  await shown(page.getByLabel('Phone number', { exact: true })).fill(phone(8));
  await button('Add and replace Om V Patil').click();
  await see('Replaced by Late Entry');
  assert.deepEqual(await roster(teams[1]), ['Late Entry', 'Neel Das', 'Ravi Younger']);
  assert.equal((await joined.client.rpc('submit_tournament_player_form', { p_tournament_id: tournament, p_role: 'AR', p_phone: phone(1), p_note: '', p_answers: {} })).error !== null, true);
  pass('captain guard, backout, reinstate, pool and new replacements update the real squads; a backed-out player cannot register again');

  // 6. Same device sees the new squads
  await setup(); // The saved draft reopens at the players step.
  await see('Spare One');
  await see('Late Entry');
  for (const gone of ['Self Joined', 'Om V Patil']) await expect(shown(page.getByText(gone, { exact: true }))).toHaveCount(0);
  await expect(shown(page.getByText('3/3 selected', { exact: true }))).toHaveCount(2);
  await expect(shown(page.getByText('Playing XI incomplete', { exact: true }))).toHaveCount(0);
  await shot('3-squad-after');
  pass('match setup on the same device shows replacements and drops backed-out players');

  // 7. Claims, before the first match
  const ownerPage = page;
  await signIn(ravi);
  await page.goto(`${APP}/wricket/my-wricket?section=applications`);
  await button(`I am Ravi Kumar in ${name}`).click();
  await expect(button(`I am Ravi Younger in ${name}`)).toBeVisible();
  await button('Yes, I’m Ravi Kumar').click();
  await see('Approved');
  await expect(shown(page.getByText('ADDED BY THE ORGANISER', { exact: true }))).toHaveCount(0);
  await shot('4-claimed');
  const claimed = (await rows()).find(row => row.account_id === ravi.id);
  assert.equal(claimed.player_id, ravi.playerId);
  assert.ok((await checked(admin.from('team_players').select('player_id').eq('team_id', teams[0].id))).some(row => row.player_id === ravi.playerId));
  assert.ok((await ravi.client.rpc('claim_imported_registration', { p_registration_id: (await regOf('Ravi Younger')).id })).error);
  const offered = await checked(fresh.client.rpc('list_my_claimable_registrations'));
  assert.deepEqual(offered.map(row => row.player_name), ['Neel Das']);
  await checked(fresh.client.rpc('claim_imported_registration', { p_registration_id: offered[0].registration_id }));
  assert.equal((await checked(admin.from('players').select('profile_id').eq('id', (await regOf('Neel Das')).player_id).single())).profile_id, fresh.id);
  pass('claiming links the verified phone to one player only, with and without an existing profile');

  // 8. Privacy
  for (const other of [stranger, ravi]) {
    const seen = await checked(other.client.from('tournament_player_registrations').select('account_id').eq('tournament_id', tournament));
    assert.ok(seen.every(row => row.account_id === other.id));
    for (const [rpc, args] of [['back_out_tournament_player', { p_registration_id: joinedId }], ['reinstate_tournament_player', { p_registration_id: joinedId }],
      ['get_tournament_import_template', { p_tournament_id: tournament }], ['import_tournament_players', { p_tournament_id: tournament, p_rows: [], p_source: 'SIMPLE' }]]) {
      assert.match((await other.client.rpc(rpc, args)).error?.message ?? '', /organiser/i, rpc);
    }
  }
  assert.deepEqual(await checked(stranger.client.rpc('list_my_claimable_registrations')), []);
  pass('other accounts cannot read contact details, change players or see claims');

  // 9. Play with imported players
  page = ownerPage;
  await setup(); // The saved draft reopens at the players step.
  await see('Late Entry');
  await button('Continue to toss').click();
  await button('On-field toss').click();
  await button('Pune Kings').click();
  await button('Bat first').click();
  await button('Review match').click();
  await button('Start scoring').click();
  await page.waitForURL(url => url.pathname.endsWith('/score'), { timeout: 60_000 });
  await expect.poll(async () => (await checked(admin.from('matches').select('status').eq('tournament_id', tournament))).map(row => row.status)).toEqual(['IN_PROGRESS']);
  await shot('5-scoring');
  pass('a match starts with imported, replaced and claimed players');

  // 10. Replacements close after the first match starts
  await registrations();
  await button('Mark Spare One backed out').click();
  await button('Confirm backout for Spare One').click();
  await button('Replace Spare One').click();
  await button('Choose Template Player, Batter').click();
  await button('Replace Spare One with Template Player').click();
  await see('Replacements close once the team starts its first match');
  await shown(page.getByRole('button', { name: 'Cancel', exact: true })).click();
  await button('Reinstate Spare One').click();
  await expect(button('Mark Spare One backed out')).toBeVisible();
  assert.ok((await roster(teams[0])).includes('Spare One'));
  pass('after the first match, replacement is refused and reinstating still works');

  // 11. What the backed-out player sees
  await signIn(joined);
  await page.goto(`${APP}/wricket/tournament/${tournament}?tab=players`);
  await see('Backed out');
  assert.equal(await button('Withdraw application').count(), 0);
  assert.equal(await button('Request to join').count(), 0);
  assert.equal((await page.locator('body').innerText()).includes('Injured'), false);
  pass('a backed-out player sees their status, without the reason or a way to rejoin');
  assert.deepEqual(errors, []);
  pass('no browser page errors');
} catch (error) {
  if (page) { await shot('failure').catch(() => undefined); console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 2500)); }
  throw error;
} finally {
  await browser.close();
}
