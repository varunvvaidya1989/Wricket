import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ANON, SERVICE, createStage1Db, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';
import {
  createAuctionImportStore, createAuctionYodhaClient, createAuctionYodhaImportHandler, mergeChoices, playingRole,
  type AuctionImportUser, type AuctionSquads,
} from '../../supabase/functions/auction-yodha-import/handler.mjs';

// The real Edge Function handler on the real migrations (PGlite); only AuctionYodha and Auth are stand-ins.
const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
const OWNER = id('a1'); const STRANGER = id('a2'); const GUEST = id('a3');
const POOL = id('b1'); const SECOND = id('b2'); const TEAMS_MODE = id('b3');
const EXISTING = id('c1');
const as = (account: string): Persona => ({ name: account, account, role: 'authenticated' });

let db: PGlite;
let squads: AuctionSquads;
let users: Record<string, AuctionImportUser>;
let asked: Record<string, any>[];

const player = (key: string, extra: Partial<AuctionSquads['teams'][0]['players'][0]> = {}) => ({
  id: key, name: `Player ${key}`, phone: `98765000${key.slice(1).padStart(2, '0')}`, email: null, role: 'Batsman', tags: [], isCaptain: false, isIcon: false, ...extra,
});
const baseSquads = (): AuctionSquads => ({
  contractVersion: 1, tournament: { id: 'ay-t1', name: 'Winter Auction' }, auction: { id: 'ay-a1', name: 'Auction' }, squadVersion: 0,
  teams: [
    { id: 'ta', name: 'Lions', color: '#112233', logoUrl: 'https://media.example.com/lions.png', players: [player('p1', { isCaptain: true, email: 'one@example.com' }), player('p2', { role: 'Bowling All-rounder', isIcon: true })] },
    { id: 'tb', name: 'Super Tigers', color: 'red', logoUrl: 'http://insecure/x.png', players: [player('p3', { role: 'Bowler' }), player('p4')] },
  ],
});

const client = {
  auth: { getUser: async (token: string) => ({ data: { user: users[token] ?? null }, error: null }) },
  rpc: async (name: string, args: Record<string, unknown>) => {
    const keys = Object.keys(args);
    const values = Object.entries(args).map(([key, value]) => (key === 'p_squads' ? JSON.stringify(value) : value));
    try {
      const [row] = await runAs<{ r: unknown }>(db, SERVICE, `select public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(', ')}) as r`, values);
      return { data: row.r, error: null };
    } catch (error) { return { data: null, error }; }
  },
};
async function send(body: Record<string, unknown>, token: string | null = 'owner') {
  const handler = createAuctionYodhaImportHandler({
    store: createAuctionImportStore(client),
    provider: async request => {
      asked.push(request);
      if (request.action === 'list') return { contractVersion: 1, auctions: [{ auctionId: 'ay-a1', tournamentId: 'ay-t1' }, { auctionId: 'ay-a2', tournamentId: 'ay-t2' }] };
      return structuredClone(squads);
    },
  });
  const response = await handler(new Request('https://x.test', { method: 'POST', body: JSON.stringify({ tournamentId: POOL, auctionId: 'ay-a1', ...body }),
    headers: token ? { Authorization: `Bearer ${token}` } : {} }));
  return { status: response.status, body: await response.json() };
}
const preview = (extra = {}) => send({ action: 'preview', ...extra });
const doImport = (extra = {}) => send({ action: 'import', squadVersion: squads.squadVersion, ...extra });
const statuses = (body: any) => Object.fromEntries(body.players.map((row: any) => [row.id, row.status]));
const rosters = async (tournament = POOL) => Object.fromEntries((await db.query<{ team: string; names: string[] }>(
  `select t.name as team, coalesce(array_agg(p.display_name order by p.display_name) filter (where p.id is not null), '{}') as names
   from public.teams t left join public.team_players tp on tp.team_id = t.id left join public.players p on p.id = tp.player_id
   where t.tournament_id = $1 group by t.id, t.name`, [tournament])).rows.map(row => [row.team, row.names]));
const teamId = async (name: string) => (await db.query<{ id: string }>('select id from public.teams where name = $1', [name])).rows[0].id;
const registrationId = async (name: string) => (await db.query<{ id: string }>(
  'select r.id from public.tournament_player_registrations r join public.players p on p.id = r.player_id where p.display_name = $1', [name])).rows[0].id;
const startMatch = (a: string, b: string) => db.query(`insert into public.matches(tournament_id, team_a_id, team_b_id, format, status, created_by)
  values ($1, $2, $3, 'T20', 'IN_PROGRESS', $4)`, [POOL, a, b, OWNER]);
const swap = () => { [squads.teams[0].players, squads.teams[1].players] = [squads.teams[1].players, squads.teams[0].players]; squads.squadVersion += 1; };

beforeAll(async () => {
  db = await createStage1Db();
  await db.exec(`
    insert into auth.users(id) values ('${OWNER}'), ('${STRANGER}'), ('${GUEST}');
    insert into public.profiles(id, display_name) select id, 'User ' || right(id::text, 2) from auth.users on conflict (id) do update set display_name = excluded.display_name;
    insert into public.tournaments(id, name, format, start_date, created_by, visibility, guest_viewing, players_per_team, planned_team_count, settings) values
      ('${POOL}', 'Pool Cup', 'T20', '2027-01-10', '${OWNER}', 'PUBLIC', true, 2, 4, '{"entryMode":"PLAYER_POOL"}'),
      ('${SECOND}', 'Second Cup', 'T20', '2027-01-10', '${OWNER}', 'PUBLIC', true, 11, null, '{"entryMode":"PLAYER_POOL"}'),
      ('${TEAMS_MODE}', 'Teams Cup', 'T20', '2027-01-10', '${OWNER}', 'PUBLIC', false, 11, null, '{"entryMode":"EXISTING_TEAMS"}');
    update public.tournament_registration_settings set published_at = now(), registration_open = true;`);
}, 120_000);
afterAll(async () => { await db?.close(); });

beforeEach(async () => {
  squads = baseSquads();
  asked = [];
  users = {
    owner: { id: OWNER, email: 'owner@example.com', email_confirmed_at: '2026-01-01', phone: '919876500099', phone_confirmed_at: '2026-01-01' },
    stranger: { id: STRANGER, phone: '919000000001', phone_confirmed_at: '2026-01-01' },
    unverified: { id: OWNER, email: 'owner@example.com', email_confirmed_at: '2026-01-01', phone: '919876500099', phone_confirmed_at: null },
    emailOnly: { id: OWNER, email: 'owner@example.com', email_confirmed_at: '2026-01-01' },
  };
  await db.exec(`
    delete from public.matches; delete from public.tournament_auction_links; delete from public.team_players; delete from public.teams;
    delete from public.tournament_player_registrations; delete from public.tournament_player_import_batches; delete from public.players;
    update public.sport_feature_flags set enabled = true where feature_key = 'auction_yodha_import';
    insert into public.teams(id, tournament_id, name, short_name, color_hex) values ('${EXISTING}', '${POOL}', 'lions', 'LIO', '#000000');`);
});

describe('who can import', () => {
  it('sends AuctionYodha only the phone the login has verified, whatever the app sends', async () => {
    await send({ action: 'list', contact: { phone: '910000000000', email: 'someone@else.com' }, phone: '910000000000' });
    expect(asked).toEqual([{ action: 'list', contact: { phone: '919876500099' } }]);
    for (const user of ['unverified', 'emailOnly'] as const) expect((await send({ action: 'list' }, user)).body.code).toBe('CONTACT_REQUIRED');
    expect(asked).toHaveLength(1);
  });

  it('refuses anyone who is not a SportStage organiser before asking AuctionYodha', async () => {
    expect((await send({ action: 'list' }, null)).status).toBe(401);
    expect((await send({ action: 'list' }, 'expired')).status).toBe(401);
    for (const action of ['list', 'preview', 'import']) {
      expect(await send({ action, squadVersion: 0 }, 'stranger')).toMatchObject({ status: 409, body: { error: 'Only a tournament organiser can import from AuctionYodha' } });
    }
    expect((await send({ action: 'list', tournamentId: TEAMS_MODE })).body.error).toMatch(/player pool/);
    await db.exec("update public.sport_feature_flags set enabled = false where feature_key = 'auction_yodha_import'");
    expect((await send({ action: 'list' })).body.error).toMatch(/not available yet/);
    expect(asked).toEqual([]);
  });

  it('keeps the database functions away from clients', async () => {
    for (const persona of [ANON, as(OWNER)]) {
      await expect(runAs(db, persona, 'select public.import_auction_yodha_squads($1,$2,$3)', [OWNER, POOL, JSON.stringify(squads)])).rejects.toThrow(/permission denied/);
      await expect(runAs(db, persona, 'select public.preview_auction_yodha_import($1,$2,$3)', [OWNER, POOL, JSON.stringify(squads)])).rejects.toThrow(/permission denied/);
      await expect(runAs(db, persona, "select public.auction_yodha_import_context($1,$2,'{}')", [OWNER, POOL])).rejects.toThrow(/permission denied/);
      await expect(runAs(db, persona, 'select * from public.tournament_auction_players')).rejects.toThrow(/permission denied/);
    }
    await doImport();
    expect(await runAs(db, as(OWNER), 'select external_tournament_id from public.tournament_auction_links')).toEqual([{ external_tournament_id: 'ay-t1' }]);
    expect(await runAs(db, as(STRANGER), 'select * from public.tournament_auction_links')).toEqual([]);
  });
});

describe('import', () => {
  it('previews without saving, then creates teams, players and labels', async () => {
    const { body } = await preview();
    expect(statuses(body)).toEqual({ p1: 'NEW', p2: 'NEW', p3: 'NEW', p4: 'NEW' });
    expect(body).toMatchObject({ blockers: [], removed: [], squadVersion: 0, tournamentName: 'Winter Auction', availableTeams: [{ id: EXISTING, name: 'lions' }] });
    expect(await rosters()).toEqual({ lions: [] });

    expect((await doImport()).body).toEqual({ teamsCreated: 2, imported: 4, assigned: 0, moved: 0, unchanged: 0, skipped: [] });
    expect(await rosters()).toEqual({ lions: [], Lions: ['Player p1', 'Player p2'], 'Super Tigers': ['Player p3', 'Player p4'] });
    const { rows } = await db.query(`select p.display_name as name, r.playing_role as role, r.contact_phone_e164 as phone, r.contact_email as email, r.source, r.account_id,
      a.captain_label, a.icon_label, a.assigned_by from public.tournament_player_registrations r join public.players p on p.id = r.player_id
      join public.tournament_player_allocations a on a.registration_id = r.id order by 1 limit 2`);
    expect(rows).toEqual([
      { name: 'Player p1', role: 'BAT', phone: '+919876500001', email: 'one@example.com', source: 'IMPORT', account_id: null, captain_label: true, icon_label: false, assigned_by: OWNER },
      { name: 'Player p2', role: 'AR', phone: '+919876500002', email: null, source: 'IMPORT', account_id: null, captain_label: false, icon_label: true, assigned_by: OWNER },
    ]);
    const teams = await db.query("select short_name, color_hex, logo_url from public.teams where name in ('Lions','Super Tigers') order by name");
    expect(teams.rows).toEqual([{ short_name: 'LIO', color_hex: '#112233', logo_url: 'https://media.example.com/lions.png' }, { short_name: 'SUP', color_hex: '#2563EB', logo_url: null }]);
    expect((await db.query('select source, submitted_count, imported_count, imported_by from public.tournament_player_import_batches')).rows)
      .toEqual([{ source: 'AUCTION_YODHA', submitted_count: 4, imported_count: 4, imported_by: OWNER }]);
  });

  it('is safe to send twice', async () => {
    await doImport();
    const before = await rosters();
    expect((await doImport()).body).toMatchObject({ teamsCreated: 0, imported: 0, unchanged: 4, skipped: [] });
    expect(await rosters()).toEqual(before);
  });

  it('uses the matched team, and refuses teams from elsewhere or matched twice', async () => {
    expect((await doImport({ teams: { ta: EXISTING, tb: EXISTING } })).body.error).toMatch(/only once/);
    expect((await doImport({ teams: { ta: id('ff') } })).body.error).toMatch(/from this tournament/);
    expect((await doImport({ teams: { ta: EXISTING } })).body.teamsCreated).toBe(1);
    expect(await rosters()).toEqual({ lions: ['Player p1', 'Player p2'], 'Super Tigers': ['Player p3', 'Player p4'] });
    expect((await preview()).body.availableTeams).toHaveLength(0);
  });

  it('asks for missing details and takes the organiser\'s corrections and exclusions', async () => {
    squads.teams[0].players[0] = player('p1', { phone: null, role: null });
    squads.teams[1].players[0] = player('p3', { phone: '98765 00004', name: 'player  P4' });
    expect(statuses((await preview()).body)).toEqual({ p1: 'INVALID_ROLE', p2: 'NEW', p3: 'NEW', p4: 'DUPLICATE' });
    const fixes = { players: { p1: { role: 'WK', phone: '+12025550123' }, p4: { excluded: true } } };
    expect(statuses((await preview(fixes)).body)).toEqual({ p1: 'NEW', p2: 'NEW', p3: 'NEW', p4: 'EXCLUDED' });
    expect((await doImport(fixes)).body).toMatchObject({ imported: 3, skipped: [{ id: 'p4', reason: 'EXCLUDED' }] });
  });

  it('keeps existing registrations: assigns a free one, leaves pending, rejected and placed ones', async () => {
    await db.exec(`insert into public.players(id, display_name) select ('00000000-0000-4000-8000-0000000000d' || n)::uuid, 'Player p' || n from generate_series(1, 4) n;
      insert into public.tournament_player_registrations(tournament_id, account_id, player_id, playing_role, contact_phone, status, payment_status, payment_required, guardian_managed)
      select '${POOL}', '${GUEST}', ('00000000-0000-4000-8000-0000000000d' || n)::uuid, 'WK', '987650000' || n,
        case n when 3 then 'PENDING' when 4 then 'REJECTED' else 'APPROVED' end, 'NOT_REQUIRED', false, true from generate_series(1, 4) n;`);
    await runAs(db, as(OWNER), 'select public.allocate_tournament_player($1,$2,false,false)', [await registrationId('Player p2'), EXISTING]);
    expect(statuses((await preview()).body)).toEqual({ p1: 'ASSIGN', p2: 'EDITED_HERE', p3: 'NOT_APPROVED', p4: 'NOT_APPROVED' });
    expect((await doImport()).body).toMatchObject({ imported: 0, assigned: 1 });
    expect(await rosters()).toEqual({ lions: ['Player p2'], Lions: ['Player p1'], 'Super Tigers': [] });
    expect((await db.query('select count(*)::int as n from public.tournament_player_registrations')).rows).toEqual([{ n: 4 }]);
  });

  it('stops everything when a squad or the team count does not fit', async () => {
    squads.teams[0].players.push(player('p5'));
    const { body } = await preview();
    expect(body.blockers).toEqual([expect.stringContaining('Lions would have 3 players, but squads are limited to 2')]);
    expect((await doImport()).body.error).toBe(body.blockers[0]);
    squads = baseSquads();
    squads.teams.push({ ...squads.teams[0], id: 'tc', name: 'C', players: [] }, { ...squads.teams[0], id: 'td', name: 'D', players: [] });
    expect((await doImport()).body.error).toMatch(/needs 5 teams.*set up for 4/);
    expect(await rosters()).toEqual({ lions: [] });
  });
});

describe('importing again', () => {
  beforeEach(async () => { await doImport(); });

  it('swaps players between two full teams', async () => {
    swap();
    expect(new Set(Object.values(statuses((await preview()).body)))).toEqual(new Set(['MOVE']));
    expect((await doImport()).body).toMatchObject({ moved: 4 });
    expect(await rosters()).toMatchObject({ Lions: ['Player p3', 'Player p4'], 'Super Tigers': ['Player p1', 'Player p2'] });
  });

  it('keeps what the organiser changed in SportStage', async () => {
    const allocate = async (name: string, team: string | null) => runAs(db, as(OWNER), 'select public.allocate_tournament_player($1,$2,false,false)', [await registrationId(name), team]);
    await allocate('Player p1', EXISTING);
    await allocate('Player p2', null);
    await runAs(db, as(OWNER), 'select public.back_out_tournament_player($1,$2)', [await registrationId('Player p3'), 'Injured']);
    await runAs(db, as(OWNER), 'select public.update_imported_player_registration($1,$2,$3,$4)', [await registrationId('Player p4'), 'Renamed Here', 'WK', '9876500044']);
    expect(statuses((await preview()).body)).toEqual({ p1: 'EDITED_HERE', p2: 'EDITED_HERE', p3: 'BACKED_OUT', p4: 'UNCHANGED' });
    await doImport();
    expect(await rosters()).toEqual({ lions: ['Player p1'], Lions: [], 'Super Tigers': ['Renamed Here'] });
  });

  it('moves nobody into or out of a team that has played', async () => {
    await startMatch(await teamId('Lions'), EXISTING);
    swap();
    squads.teams[0].players.push(player('p6'));
    expect(new Set(Object.values(statuses((await preview()).body)))).toEqual(new Set(['TEAM_PLAYED']));
  });

  it('reports players who left the AuctionYodha squad without removing them', async () => {
    squads.teams[0].players.pop();
    squads.squadVersion = 1;
    expect((await preview()).body.removed).toEqual([{ name: 'Player p2', team: 'Lions' }]);
    await doImport();
    expect((await rosters()).Lions).toEqual(['Player p1', 'Player p2']);
  });

  it('refuses an out-of-date preview, another auction and a second SportStage tournament', async () => {
    squads.squadVersion = 4;
    expect((await doImport({ squadVersion: 0 })).body.code).toBe('SQUADS_CHANGED');
    expect((await doImport({ tournamentId: SECOND })).body.error).toMatch(/already imported into another/);
    expect((await send({ action: 'list' })).body).toEqual({ linked: true, auctions: [{ auctionId: 'ay-a1', tournamentId: 'ay-t1', importedElsewhere: false }] });
    expect((await send({ action: 'list', tournamentId: SECOND })).body.auctions.map((row: any) => row.importedElsewhere)).toEqual([true, false]);
    squads.auction.id = 'ay-a9';
    expect((await doImport()).body.error).toMatch(/already linked/);
    squads.tournament.id = 'ay-t2';
    expect((await doImport()).body.error).toMatch(/already linked/);
    expect(await rosters(SECOND)).toEqual({});
  });
});

describe('server client', () => {
  const secret = 'x'.repeat(40);
  const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  it('needs https and a long secret, and explains refusals without leaking details', async () => {
    expect(createAuctionYodhaClient({ url: 'http://ay.test', secret, fetch })).toBeNull();
    expect(createAuctionYodhaClient({ url: 'https://ay.test', secret: 'short', fetch })).toBeNull();
    expect(createAuctionYodhaClient({ secret, fetch })).toBeNull();
    const make = (status: number, body: unknown) => createAuctionYodhaClient({ url: 'https://ay.test', secret, fetch: reply(status, body) })!;
    await expect(make(404, { code: 'ACCOUNT_NOT_FOUND' })({})).rejects.toThrow(/No AuctionYodha account/);
    await expect(make(401, { code: 'UNAUTHORIZED', error: 'secret wrong' })({})).rejects.toThrow('AuctionYodha is unavailable right now. Try again later.');
    await expect(make(200, { contractVersion: 2 })({})).rejects.toThrow(/unavailable/);
  });
  it('maps AuctionYodha roles', () => {
    expect(['Batsman', 'Bowler', 'Batting All-rounder', 'Bowling All Rounder', 'Wicket Keeper', 'WK-Batsman', '', null].map(role => playingRole(role)))
      .toEqual(['BAT', 'BOWL', 'AR', 'AR', 'WK', 'WK', null, null]);
    expect(playingRole(null, ['Platinum', 'Bowler'])).toBe('BOWL');
  });
  it('ignores hostile choice shapes', () => {
    const merged = mergeChoices(baseSquads(), { teams: { ta: "x' or 1=1" }, players: JSON.parse('{"__proto__":{"excluded":true},"p1":7}') });
    expect(merged.teams[0].targetTeamId).toBeNull();
    expect(merged.teams[0].players[0].excluded).toBe(false);
  });
});
