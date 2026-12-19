// AuctionYodha squad import with both real servers and local databases only.
// Usage: node scripts/e2e/verify-auction-yodha-import.mjs <folder>
//   <folder>/ss     local SportStage Supabase workdir (functions/.env points at the AuctionYodha server)
//   <folder>/ay     local AuctionYodha Supabase workdir (tournaments, players and its import migration)
//   <folder>/ayapp  AuctionYodha copy served by `wrangler pages dev --port 8799 --persist-to ./state`
// The app runs with scripts/e2e/serve.mjs; its calls to 54321 are redirected to the SportStage stack.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { createClient } from '@supabase/supabase-js';
import { chromium, expect } from '@playwright/test';

const folder = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Pass the test folder');
const run = promisify(execFile);
const options = { auth: { persistSession: false, autoRefreshToken: false } };
async function stack(name) {
  const { stdout } = await run(process.execPath, ['node_modules/supabase/dist/supabase.js', 'status', '--workdir', `${folder}/${name}`, '--output', 'json']);
  const status = JSON.parse(stdout.slice(stdout.indexOf('{')));
  const url = new URL(status.API_URL);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'Only a local stack may be used');
  return { url, key: status.PUBLISHABLE_KEY, admin: createClient(url.origin, status.SERVICE_ROLE_KEY, options) };
}
// One at a time: parallel CLI calls clash over the CLI's own state file.
const ss = await stack('ss');
const ay = await stack('ay');
const checked = async result => { const { data, error } = await result; if (error) throw new Error(error.message); return data; };
const pass = text => console.info(`PASS ${text}`);
const shots = `${folder}/shots`;
await mkdir(shots, { recursive: true });
const tag = randomUUID().slice(0, 8);
const digits = String(parseInt(tag.slice(0, 6), 16) % 1e6).padStart(6, '0');
const phone = index => `98${digits}${String(index).padStart(2, '0')}`;
const password = `E2e!${randomBytes(18).toString('hex')}`;
const email = name => `bridge-${tag}-${name}@example.test`;
const id = name => `${name}-${tag}`;

// AuctionYodha's own database (D1), through Wrangler.
async function d1(sql) {
  const file = `${folder}/seed.sql`;
  await writeFile(file, sql);
  await run('wrangler', ['d1', 'execute', 'ay-bridge-local', '--local', '--persist-to', './state', '--file', '../seed.sql', '--yes'],
    { cwd: `${folder}/ayapp`, shell: true, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } });
}
const ayUser = async (name, extra) => (await checked(ay.admin.auth.admin.createUser({ email: extra?.email ?? email(name), email_confirm: true, password, ...extra }))).user.id;
async function ssUser(label, { address, verifiedPhone }) {
  const { user } = await checked(ss.admin.auth.admin.createUser({ email: address, password, email_confirm: true,
    ...(verifiedPhone && { phone: `+91${verifiedPhone}`, phone_confirm: true }) }));
  const client = createClient(ss.url.origin, ss.key, options);
  await checked(client.auth.signInWithPassword({ email: address, password }));
  await checked(client.rpc('complete_my_account_details', { p_display_name: label, p_contact_email: address, p_contact_phone: `+91${verifiedPhone ?? phone(90)}`, p_sport_codes: ['CRICKET'], p_primary_sport_code: 'CRICKET' }));
  return { id: user.id, email: address, client };
}
async function ssTournament(owner, name) {
  const { id: tournament } = await checked(ss.admin.from('tournaments').insert({ name, created_by: owner.id, format: 'T20', visibility: 'PUBLIC',
    start_date: '2027-01-10', location: 'Test ground', planned_team_count: 2, players_per_team: 3, overs_per_match: 2, settings: { status: 'ACTIVE' } }).select('id').single());
  await checked(owner.client.rpc('configure_tournament_registration', { p_tournament_id: tournament, p_entry_mode: 'PLAYER_POOL', p_published: true,
    p_open: true, p_fee_required: false, p_fee_label: '', p_payment_instructions: '' }));
  return tournament;
}
async function call(user, body) {
  const { data, error } = await user.client.functions.invoke('auction-yodha-import', { body });
  return error ? { status: error.context.status, ...await error.context.json() } : data;
}

// Accounts match by verified phone. The same email on another AuctionYodha account must not count.
const [ayOwner, ayManager, ayOther] = await Promise.all([ayUser('owner', { email: `${phone(70)}@phone.auctionyodha.local`, phone: `+91${phone(70)}`, phone_confirm: true }), ayUser('manager', { email: `${phone(80)}@phone.auctionyodha.local`, phone: `+91${phone(80)}`, phone_confirm: true }), ayUser('other', { email: email('owner') })]);
const owner = await ssUser('Bridge Owner', { address: email('owner'), verifiedPhone: phone(70) });
const manager = await ssUser('Phone Manager', { address: email('different'), verifiedPhone: phone(80) });
const outsider = await ssUser('Outsider', { address: email('outsider'), verifiedPhone: phone(60) });
const emailOnly = await ssUser('Email Only', { address: email('emailonly') });
const tournament = await ssTournament(owner, `Bridge Cup ${tag}`);
const outsiderTournament = await ssTournament(outsider, `Outsider Cup ${tag}`);
const emailOnlyTournament = await ssTournament(emailOnly, `Email Cup ${tag}`);
await checked(ss.admin.from('tournament_members').insert({ tournament_id: tournament, account_id: manager.id, role: 'ADMIN', status: 'ACTIVE' }));
await checked(ss.admin.from('sport_feature_flags').update({ enabled: true, rollout_percentage: 100 }).eq('feature_key', 'auction_yodha_import'));

await checked(ay.admin.from('tournaments').insert([
  { id: id('mine'), name: 'Winter Auction', venue: 'Pune', date: '2026-12-10', created_by_user_id: ayOwner, data: { managerUserIds: [ayManager] } },
  { id: id('theirs'), name: 'Private Auction', created_by_user_id: ayOther, data: {} },
]));
const playerUser = await ayUser('arun');
const people = [['arun', 'Arun Rao', 'Batsman', 11], ['bala', 'Bala Iyer', 'Bowling All-rounder', 12], ['chris', 'Chris Dsouza', null, null], ['deep', 'Deep Shah', 'Bowler', 14], ['esha', 'Esha Patil', 'Bowler', 15], ['unsold', 'Unsold Person', 'Batsman', 16]];
await checked(ay.admin.from('players').insert(people.map(([key, name, role, number]) => ({ id: id(key), player_name: name, playing_role: role,
  mobile: number && phone(number), user_id: key === 'arun' ? playerUser : null }))));
const now = '2026-12-10T10:00:00Z';
const auction = (key, tour, status) => `INSERT INTO auctions_v2 (id,room_code,tournament_id,name,created_by,status,is_draft,created_at,updated_at) VALUES ('${id(key)}','${id(key)}','${id(tour)}','${key} auction','x','${status}',0,'${now}','${now}');`;
const team = (key, name) => `INSERT INTO auction_teams (id,auction_id,name,captain_player_id,captain_base_price,purse,remaining_purse,color) VALUES ('${id(key)}','${id('main')}','${name}','${key === 'lions' ? id('arun') : `__none_${id(key)}`}',0,1000,500,'#19AF74');`;
const sold = (key, name, teamKey) => `INSERT INTO auction_players (id,auction_id,player_id,player_name,team_id,status,is_captain,base_price,sold_price) VALUES ('${id(`slot-${key}`)}','${id('main')}','${id(key)}','${name}',${teamKey ? `'${id(teamKey)}','sold'` : "NULL,'unsold'"},${key === 'arun' ? 1 : 0},100,4321);`;
await d1([auction('main', 'mine', 'completed'), auction('secret', 'theirs', 'completed'), auction('live', 'mine', 'active'), team('lions', 'Lions'), team('tigers', 'Tigers'),
  sold('arun', 'Arun Rao', 'lions'), sold('bala', 'Bala Iyer', 'lions'), sold('chris', 'Chris Dsouza', 'tigers'), sold('deep', 'Deep Shah', 'tigers'), sold('unsold', 'Unsold Person')].join('\n'));

const rosters = async () => Object.fromEntries((await checked(ss.admin.from('teams').select('name,team_players(players(display_name))').eq('tournament_id', tournament)))
  .map(row => [row.name, row.team_players.map(member => member.players.display_name).sort()]));

// Access, through the real HTTP path.
const refused = [
  [await call(owner, { action: 'preview', tournamentId: tournament, auctionId: id('secret') }), 'AUCTION_NOT_FOUND'],
  [await call(owner, { action: 'import', tournamentId: tournament, auctionId: id('secret'), squadVersion: 0 }), 'AUCTION_NOT_FOUND'],
  [await call(owner, { action: 'preview', tournamentId: tournament, auctionId: id('live') }), 'AUCTION_NOT_COMPLETED'],
  [await call(outsider, { action: 'list', tournamentId: outsiderTournament, contact: { phone: `91${phone(70)}` } }), 'ACCOUNT_NOT_FOUND'],
  [await call(emailOnly, { action: 'list', tournamentId: emailOnlyTournament }), 'CONTACT_REQUIRED'],
  [await call(outsider, { action: 'preview', tournamentId: outsiderTournament, auctionId: id('main') }), 'ACCOUNT_NOT_FOUND'],
  [await call(outsider, { action: 'list', tournamentId: tournament }), 'REFUSED'],
  [await call({ client: createClient(ss.url.origin, ss.key, options) }, { action: 'list', tournamentId: tournament }), 'UNAUTHENTICATED'],
];
for (const [answer, code] of refused) assert.equal(answer.code, code);
pass("other people's auctions, a live auction, outsiders and signed-out calls are refused");
assert.deepEqual((await call(manager, { action: 'list', tournamentId: tournament })).auctions.map(row => row.auctionId), [id('main')]);
pass('a manager is recognised by verified phone');

const browser = await chromium.launch({ channel: process.env.WRICKET_E2E_CHROME_CHANNEL || 'chrome' });
const errors = [];
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
await context.routeWebSocket(/:54321\//, socket => socket.close());
await context.route('**/*', route => {
  const url = new URL(route.request().url());
  if (url.port === '54321') { url.host = ss.url.host; return route.continue({ url: url.href }); }
  return ['127.0.0.1', 'localhost'].includes(url.hostname) || !url.protocol.startsWith('http') ? route.continue() : route.abort('blockedbyclient');
});
const page = await context.newPage();
page.setDefaultTimeout(45_000);
page.on('pageerror', error => errors.push(error.message));
const APP = 'http://127.0.0.1:4173';
const shown = locator => locator.filter({ visible: true });
const button = label => shown(page.getByRole('button', { name: label, exact: true }));
const see = (value, exact = true) => expect(shown(page.getByText(value, { exact })).first()).toBeVisible({ timeout: 30_000 });
const shot = label => page.screenshot({ path: `${shots}/${label}.png`, fullPage: true });
const review = button('Review squads, Winter Auction, main auction');

try {
  await page.goto(`${APP}/auth?returnTo=${encodeURIComponent('/wricket')}`, { timeout: 180_000 });
  await page.getByLabel('Email address', { exact: true }).fill(owner.email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await button('Sign in').click();
  await page.waitForURL(url => !url.pathname.startsWith('/auth'));
  await page.goto(`${APP}/wricket/tournament/${tournament}?tab=settings`);
  await button('Registrations').click();
  await button('Import auction squads').click();
  await see('Winter Auction');
  assert.equal(await page.getByText('Private Auction').count(), 0);
  await shot('1-list');
  await review.click();
  await see('1 player needs details');
  assert.equal(await page.getByText(/Unsold Person|4321/).count(), 0);
  await shot('2-preview');
  assert.deepEqual(await rosters(), {});
  await button('Add details for Chris Dsouza').click();
  await page.getByRole('radio', { name: 'Wicketkeeper', exact: true }).click();
  await page.getByLabel('Phone number').fill(phone(13));
  await button('Save details').click();
  await button('Import 4 players').click();
  await see('Squads are in SportStage.');
  await shot('3-imported');
  assert.deepEqual(await rosters(), { Lions: ['Arun Rao', 'Bala Iyer'], Tigers: ['Chris Dsouza', 'Deep Shah'] });
  const saved = await checked(ss.admin.from('tournament_player_registrations').select('contact_phone_e164,contact_email,playing_role,status,source,account_id,players!player_id(display_name)').eq('tournament_id', tournament));
  const arun = saved.find(row => row.players.display_name === 'Arun Rao');
  assert.deepEqual({ ...arun, players: undefined }, { contact_phone_e164: `+91${phone(11)}`, contact_email: email('arun'), playing_role: 'BAT', status: 'APPROVED', source: 'IMPORT', account_id: null, players: undefined });
  pass('the organiser imports squads in the app; unsold players and prices never appear');
  await button('View registrations').click();
  await see('Arun Rao', false);
  await shot('4-registrations');

  // After the auction: Bala backs out, Esha replaces them, Arun and Deep swap teams.
  const slot = (key, name, teamKey) => ({ id: id(`slot-${key}`), teamId: id(teamKey), player: { playerId: id(key), name }, tags: [] });
  const none = { captain: null, owner: null, icon: null };
  await d1(`INSERT INTO auction_post_rosters (auction_id,version,state,updated_at) VALUES ('${id('main')}',1,'${JSON.stringify({ auctionId: id('main'),
    slots: [slot('deep', 'Deep Shah', 'lions'), slot('esha', 'Esha Patil', 'lions'), slot('chris', 'Chris Dsouza', 'tigers'), slot('arun', 'Arun Rao', 'tigers')],
    roles: { [id('lions')]: none, [id('tigers')]: none } })}','${now}');`);
  assert.equal((await call(owner, { action: 'import', tournamentId: tournament, auctionId: id('main'), squadVersion: 0 })).code, 'SQUADS_CHANGED');
  await page.goto(`${APP}/wricket/tournament/${tournament}/auction-import`);
  await review.click();
  await see('Moves here from Lions');
  await see('No longer in an AuctionYodha squad');
  await shot('5-changes');
  await button('Import 3 players').click();
  await see('2 players moved', false);
  assert.deepEqual(await rosters(), { Lions: ['Bala Iyer', 'Deep Shah', 'Esha Patil'], Tigers: ['Arun Rao', 'Chris Dsouza'] });
  pass('post-auction swaps and a replacement arrive on the second import; the player who left is only reported');
  const body = { action: 'import', tournamentId: tournament, auctionId: id('main'), squadVersion: 1 };
  const repeats = await Promise.all([call(owner, body), call(manager, body)]);
  assert.deepEqual(repeats.map(answer => [answer.imported, answer.moved, answer.unchanged]), [[0, 0, 4], [0, 0, 4]]);
  pass('two organisers importing at the same time change nothing twice');

  await checked(ay.admin.from('tournaments').update({ created_by_user_id: ayOther }).eq('id', id('mine')));
  assert.equal((await call(owner, body)).code, 'AUCTION_NOT_FOUND');
  await page.reload();
  await see('No completed auctions');
  pass('removing the organiser on AuctionYodha ends access immediately');
  assert.deepEqual(errors, []);
  pass('no page errors');
} catch (error) {
  await shot('failed').catch(() => undefined);
  throw error;
} finally { await browser.close(); }
