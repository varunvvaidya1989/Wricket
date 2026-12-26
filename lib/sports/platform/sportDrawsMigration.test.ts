import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { applyMigrations, createDbBefore, RestClient, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';

import { groupLayout, knockoutLayout } from './draw';

/** Runs draws through the real commands over every migration: draft, confirm, play, progress, correct. */

const MIGRATION = '20261226090000_editable_sport_draws.sql';
const id = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`;
const OWNER = id(1);
const OUTSIDER = id(2);
const PLAYERS = Array.from({ length: 8 }, (_, index) => id(11 + index));
const profileOf = (account: string) => account.replace(/^0{8}/, '10000000');
const TIE = [{ format: 'SINGLES', label: 'Singles 1' }, { format: 'DOUBLES', label: 'Doubles 1' }, { format: 'SINGLES', label: 'Singles 2' }];

let db: PGlite;
let league = '';
let cup = '';
let entries: string[] = [];
let squads: string[] = [];
let venue = '';

const persona = (account: string): Persona => ({ name: account === OWNER ? 'owner' : 'outsider', account, role: 'authenticated' });
const rpc = (name: string, args: Record<string, unknown>, account = OWNER) => new RestClient(db, persona(account)).rpc(name, args);
async function ok(name: string, args: Record<string, unknown>) {
  const { data, error } = await rpc(name, args);
  expect(error, name).toBeNull();
  return data;
}
async function refused(name: string, args: Record<string, unknown>, message: RegExp, account = OWNER) {
  expect((await rpc(name, args, account)).error?.message ?? 'was allowed').toMatch(message);
}
const all = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const one = async <T>(sql: string, params: unknown[] = []) => (await all<T>(sql, params))[0];

const draft = (competition: string, format: string, layout: unknown, extra: Record<string, unknown> = {}) => ({
  p_competition_id: competition, p_division_key: 'OPEN', p_format: format, p_layout: JSON.stringify(layout), p_seeds: '{}',
  p_legs: 1, p_tie_matches: null, p_expected_version: 0, ...extra,
});
async function confirmed(competition: string, format: string, layout: unknown, extra: Record<string, unknown> = {}): Promise<string> {
  const saved = await ok('save_sport_draw', draft(competition, format, layout, extra));
  await ok('confirm_sport_draw', { p_draw_id: saved.draw_id, p_expected_version: saved.version });
  return saved.draw_id;
}
interface Spot { id: string; group_number: number; round: number; position: number; entrant_a_id: string | null; entrant_b_id: string | null; winner_entry_id: string | null; fixture_id: string | null; scheduled_at: Date | null; court: string | null }
const spots = (draw: string) => all<Spot>('select * from public.sport_draw_matches where draw_id = $1 order by group_number, round, position', [draw]);
const spot = async (draw: string, round: number, position: number) => (await spots(draw)).find(item => item.round === round && item.position === position)!;
const award = async (draw: string, round: number, position: number, winner: string) =>
  ok('award_sport_fixture', { p_fixture_id: (await spot(draw, round, position)).fixture_id, p_fixture_match_id: null, p_winner_entry_id: winner, p_reason: 'Opponent absent' });
const clearArgs = async (draw: string, round: number, position: number) =>
  ({ p_fixture_id: (await spot(draw, round, position)).fixture_id, p_fixture_match_id: null, p_reason: 'Wrong side awarded' });

async function seedCompetitions() {
  [league, cup] = [randomUUID(), randomUUID()];
  entries = PLAYERS.map(() => randomUUID());
  squads = [randomUUID(), randomUUID(), randomUUID()];
  venue = randomUUID();
  await db.exec(`
    set session_replication_role = replica;
    insert into public.sport_competitions(id, sport_id, kind, name, visibility, lifecycle, owner_account_id)
      select c.id::uuid, s.id, c.kind::public.sport_competition_kind, c.name, 'PUBLIC', 'PUBLISHED', '${OWNER}'
      from (values ('${league}', 'LEAGUE', 'Club league'), ('${cup}', 'TOURNAMENT', 'Club cup')) c(id, kind, name), public.sports s where s.code = 'BADMINTON';
    insert into public.sport_competition_points_rules(competition_id, win_points, draw_points, loss_points, walkover_points) values ('${league}', 3, 1, 0, 2), ('${cup}', 3, 1, 0, 2);
    insert into public.sport_competition_team_tie_rules(competition_id, max_rubbers_per_player, allow_singles_and_doubles) values ('${cup}', 5, true);
    insert into public.sport_competition_venues(id, competition_id, name, display_order) values ('${venue}', '${league}', 'Hall', 0);
    insert into public.sport_competition_entries(id, competition_id, entry_kind, status, accepted_at, approved_at) values
      ${entries.map(entry => `('${entry}', '${league}', 'PLAYER', 'APPROVED', now(), now())`).join(', ')},
      ${squads.map(entry => `('${entry}', '${cup}', 'SQUAD', 'APPROVED', now(), now())`).join(', ')};
    insert into public.sport_league_players(entry_id, competition_id, division_key, sport_profile_id, display_name_snapshot) values
      ${entries.map((entry, index) => `('${entry}', '${league}', 'OPEN', '${profileOf(PLAYERS[index])}', 'Player ${index + 1}')`).join(', ')};
    insert into public.sport_tournament_squads(entry_id, competition_id, division_key, source_team_id, name_snapshot, captain_account_id, roster_locked_at) values
      ${squads.map((entry, index) => `('${entry}', '${cup}', 'OPEN', gen_random_uuid(), 'Squad ${index + 1}', '${PLAYERS[index * 2]}', now())`).join(', ')};
    insert into public.sport_squad_members(squad_entry_id, sport_profile_id, display_name_snapshot, status, eligibility, accepted_at, approved_at) values
      ${squads.flatMap((entry, index) => [0, 1].map(offset => `('${entry}', '${profileOf(PLAYERS[index * 2 + offset])}', 'Player', 'APPROVED', '["SINGLES","DOUBLES"]', now(), now())`)).join(', ')};
    set session_replication_role = origin;`);
}

describe('editable draws', () => {
  beforeAll(async () => {
    const before = await createDbBefore(MIGRATION);
    db = before.db;
    const accounts = [OWNER, OUTSIDER, ...PLAYERS];
    await db.exec(`
      insert into auth.users(id) values ${accounts.map(account => `('${account}')`).join(', ')};
      insert into public.profiles(id, display_name) values ${accounts.map(account => `('${account}', 'Member')`).join(', ')};
      set session_replication_role = replica;
      insert into public.account_sports(account_id, sport_id, access_status) select a::uuid, s.id, 'ACTIVE' from unnest(array[${accounts.map(account => `'${account}'`).join(', ')}]) a, public.sports s where s.code = 'BADMINTON';
      insert into public.sport_profiles(id, account_id, sport_id, display_name, status) select p.profile::uuid, p.account::uuid, s.id, 'Player', 'ACTIVE'
        from (values ${PLAYERS.map(account => `('${profileOf(account)}', '${account}')`).join(', ')}) p(profile, account), public.sports s where s.code = 'BADMINTON';
      set session_replication_role = origin;`);
    await applyMigrations(db, before.remaining);
  }, 300_000);
  beforeEach(seedCompetitions);
  afterAll(async () => { await db?.close(); });

  it('creates every round-robin pairing once, with nobody playing twice in a round', async () => {
    for (const [count, groups, legs] of [[8, 1, 1], [7, 1, 1], [5, 1, 2], [7, 2, 1], [2, 1, 2], [3, 1, 1]] as const) {
      await seedCompetitions();
      const layout = groupLayout(entries.slice(0, count), groups);
      const rows = await spots(await confirmed(league, 'ROUND_ROBIN', layout, { p_legs: legs }));
      const met = rows.map(row => [row.entrant_a_id, row.entrant_b_id].sort().join());
      const expected = layout.flatMap(group => group.flatMap((a, index) => group.slice(index + 1).map(b => [a, b].sort().join())));
      expect(met.sort()).toEqual(Array.from({ length: legs }, () => expected).flat().sort());
      // Home and away: the return match swaps sides.
      expect(new Set(rows.map(row => `${row.entrant_a_id}${row.entrant_b_id}`)).size).toBe(rows.length);
      for (const round of new Set(rows.map(row => `${row.group_number}-${row.round}`))) {
        const playing = rows.filter(row => `${row.group_number}-${row.round}` === round).flatMap(row => [row.entrant_a_id, row.entrant_b_id]);
        expect(new Set(playing).size).toBe(playing.length);
      }
      const fixtures = await all<{ display_order: number }>('select display_order from public.sport_fixtures where competition_id = $1 order by display_order', [league]);
      expect(fixtures.map(item => item.display_order)).toEqual(rows.map((_, index) => index));
      expect(rows.every(row => row.fixture_id)).toBe(true);
    }
  });

  it('plays a knockout with byes through to a champion', async () => {
    const [a, b, c, d, e] = entries;
    const draw = await confirmed(league, 'KNOCKOUT', knockoutLayout([a, b, c, d, e]));
    // Three byes: only 4 v 5 and the second semi-final (3 v 2) can be played.
    expect(await all('select id from public.sport_fixtures where competition_id = $1', [league])).toHaveLength(2);
    expect(await spot(draw, 2, 0)).toMatchObject({ entrant_a_id: a, entrant_b_id: null, fixture_id: null });
    const final = await spot(draw, 3, 0);
    await ok('plan_sport_draw_match', { p_draw_match_id: final.id, p_venue_id: venue, p_court: 'Centre', p_scheduled_at: '2027-01-10T18:00:00Z', p_duration_minutes: 60 });
    await award(draw, 1, 1, e);
    expect(await spot(draw, 2, 0)).toMatchObject({ entrant_a_id: a, entrant_b_id: e });
    await award(draw, 2, 0, e);
    await award(draw, 2, 1, b);
    const ready = await spot(draw, 3, 0);
    expect(ready).toMatchObject({ entrant_a_id: e, entrant_b_id: b });
    expect(await one('select court, venue_id, duration_minutes, scheduled_at from public.sport_fixtures where id = $1', [ready.fixture_id]))
      .toEqual({ court: 'Centre', venue_id: venue, duration_minutes: 60, scheduled_at: new Date('2027-01-10T18:00:00Z') });
    await award(draw, 3, 0, b);
    expect((await spot(draw, 3, 0)).winner_entry_id).toBe(b);
    // Knockout matches are not league points.
    expect(await all('select 1 from public.sport_competition_standings where competition_id = $1 and (points > 0 or played > 0)', [league])).toEqual([]);
  });

  it('corrects the next round when a result changes, until that round is played', async () => {
    const [a, b, c, d] = entries;
    const draw = await confirmed(league, 'KNOCKOUT', [[a, b, c, d]]);
    await award(draw, 1, 0, a);
    await award(draw, 1, 1, c);
    const final = (await spot(draw, 2, 0)).fixture_id;
    const versions = await one<{ s: number; r: number }>('select c.schedule_version s, f.row_version r from public.sport_fixtures f join public.sport_competitions c on c.id = f.competition_id where f.id = $1', [final]);
    await ok('reschedule_sport_fixture', { p_fixture_id: final, p_venue_id: venue, p_court: '1', p_scheduled_at: '2027-02-01T10:00:00Z', p_duration_minutes: 45, p_display_order: 2, p_expected_schedule_version: versions.s, p_expected_row_version: versions.r });
    // Opening the scoresheet is not play.
    await ok('prepare_sport_fixture_scoring', { p_fixture_id: final, p_fixture_match_id: null, p_rules_snapshot: {} });
    await ok('clear_sport_fixture_result', await clearArgs(draw, 1, 0));
    expect(await spot(draw, 2, 0)).toMatchObject({ entrant_a_id: null, entrant_b_id: c, fixture_id: null, court: '1', scheduled_at: new Date('2027-02-01T10:00:00Z') });
    await award(draw, 1, 0, b);
    const replaced = await spot(draw, 2, 0);
    expect(replaced).toMatchObject({ entrant_a_id: b, entrant_b_id: c });
    expect(await one('select court from public.sport_fixtures where id = $1', [replaced.fixture_id])).toEqual({ court: '1' });
    await award(draw, 2, 0, c);
    await refused('clear_sport_fixture_result', await clearArgs(draw, 1, 0), /next round has already started/);
    await ok('clear_sport_fixture_result', await clearArgs(draw, 2, 0));
    await ok('clear_sport_fixture_result', await clearArgs(draw, 1, 0));
  });

  it('advances from the scoring screen, and follows a corrected winner', async () => {
    const [a, b, c, d] = entries;
    const draw = await confirmed(league, 'KNOCKOUT', [[a, b, c, d]]);
    const match = await ok('prepare_sport_fixture_scoring', { p_fixture_id: (await spot(draw, 1, 0)).fixture_id, p_fixture_match_id: null, p_rules_snapshot: {} });
    const lease = await ok('acquire_sport_scoring_lease', { p_scoring_match_id: match, p_device_id: 'test-device-1' });
    await ok('append_sport_scoring_event', {
      p_scoring_match_id: match, p_client_event_id: randomUUID(), p_lease_token: lease.lease_token, p_kind: 'POINT', p_expected_sequence: 0, p_reverses_client_event_id: null,
      p_payload: { winner: 0, headline_score: '2-0', completion: { winner_side: 0, winner_entry_id: a, headline_score: '2-0' } },
    });
    await award(draw, 1, 1, d);
    expect(await spot(draw, 2, 0)).toMatchObject({ entrant_a_id: a, entrant_b_id: d });
    await ok('reopen_sport_scoring_match', { p_scoring_match_id: match, p_reason: 'Wrong last point' });
    expect(await spot(draw, 2, 0)).toMatchObject({ entrant_a_id: null, fixture_id: null });
  });

  it('plays team ties in the draw and keeps every knockout tie winnable', async () => {
    await refused('confirm_sport_draw', {
      p_draw_id: (await ok('save_sport_draw', draft(cup, 'KNOCKOUT', knockoutLayout(squads), { p_tie_matches: JSON.stringify(TIE.slice(0, 2)) }))).draw_id, p_expected_version: 1,
    }, /odd number/);
    const draw = await confirmed(cup, 'KNOCKOUT', knockoutLayout(squads), { p_tie_matches: JSON.stringify(TIE), p_expected_version: 1 });
    const semi = await spot(draw, 1, 1);
    expect(await all('select label from public.sport_fixture_matches where fixture_id = $1 order by display_order', [semi.fixture_id])).toEqual(TIE.map(({ label }) => ({ label })));
    const versions = await one<{ s: number }>('select schedule_version s from public.sport_competitions where id = $1', [cup]);
    const edit = { p_fixture_id: semi.fixture_id, p_expected_schedule_version: versions.s, p_expected_row_version: 1 };
    await refused('update_sport_team_tie_matches', { ...edit, p_matches: JSON.stringify(TIE.slice(0, 2)) }, /odd number/);
    await ok('update_sport_team_tie_matches', { ...edit, p_matches: JSON.stringify(TIE.slice(0, 1)) });
    await award(draw, 1, 1, squads[2]);
    const final = await spot(draw, 2, 0);
    expect(final).toMatchObject({ entrant_a_id: squads[0], entrant_b_id: squads[2] });
    // The final is decided by its matches: a side goes through as soon as it cannot be caught.
    const rubbers = await all<{ id: string; match_format: string }>('select id, match_format from public.sport_fixture_matches where fixture_id = $1 order by display_order', [final.fixture_id]);
    for (const rubber of rubbers) for (const [squad, first] of [[squads[0], 0], [squads[2], 4]] as const) {
      await ok('override_sport_team_tie_lineup', { p_fixture_match_id: rubber.id, p_entry_id: squad, p_expected_version: 0, p_reason: 'Test lineup',
        p_player_profile_ids: `{${PLAYERS.slice(first, first + (rubber.match_format === 'SINGLES' ? 1 : 2)).map(profileOf).join(',')}}` });
    }
    await ok('start_sport_team_tie', { p_fixture_id: final.fixture_id, p_reason: null });
    // Locked lineups are not play, so a wrong semi-final can still be put right.
    await ok('clear_sport_fixture_result', await clearArgs(draw, 1, 1));
    await award(draw, 1, 1, squads[2]);
    const again = (await spot(draw, 2, 0)).fixture_id;
    expect(again).not.toBe(final.fixture_id);
    expect(await all('select 1 from public.sport_fixture_matches where fixture_id = $1', [again])).toHaveLength(3);
  });

  it('ranks each group on its own and leaves the knockout out of the table', async () => {
    const [a, b, c, d] = entries;
    const groups = await confirmed(league, 'ROUND_ROBIN', [[a, b], [c, d]]);
    for (const row of await spots(groups)) await ok('award_sport_fixture', { p_fixture_id: row.fixture_id, p_fixture_match_id: null, p_winner_entry_id: row.entrant_a_id === d || row.entrant_b_id === d ? d : a, p_reason: 'Opponent absent' });
    const table = async () => Object.fromEntries((await all<{ entry_id: string }>('select entry_id, group_number, rank, points from public.sport_competition_standings where competition_id = $1', [league])).map(({ entry_id, ...row }) => [entry_id, row]));
    const expected = { [a]: { group_number: 1, rank: 1, points: 2 }, [b]: { group_number: 1, rank: 2, points: 0 }, [d]: { group_number: 2, rank: 1, points: 2 }, [c]: { group_number: 2, rank: 2, points: 0 } };
    expect(await table()).toMatchObject(expected);
    const knockout = await confirmed(league, 'KNOCKOUT', [[a, d]]);
    await award(knockout, 1, 0, d);
    expect(await table()).toMatchObject(expected);
  });

  it('can be taken back and rearranged until play starts', async () => {
    const [a, b, c, d] = entries;
    const draw = await confirmed(league, 'KNOCKOUT', [[a, b, c, d]]);
    await refused('save_sport_draw', draft(league, 'KNOCKOUT', [[a, c, b, d]], { p_expected_version: 2 }), /is confirmed/);
    await ok('prepare_sport_fixture_scoring', { p_fixture_id: (await spot(draw, 1, 0)).fixture_id, p_fixture_match_id: null, p_rules_snapshot: {} });
    await ok('reopen_sport_draw', { p_draw_id: draw });
    expect(await all('select 1 from public.sport_fixtures where competition_id = $1', [league])).toEqual([]);
    await refused('save_sport_draw', draft(league, 'KNOCKOUT', [[a, c, b, d]], { p_expected_version: 2 }), /reload before saving/);
    const saved = await ok('save_sport_draw', draft(league, 'KNOCKOUT', [[a, c, b, d]], { p_expected_version: 3 }));
    await ok('confirm_sport_draw', { p_draw_id: draw, p_expected_version: saved.version });
    expect(await spot(draw, 1, 0)).toMatchObject({ entrant_a_id: a, entrant_b_id: c });
    await award(draw, 1, 0, a);
    await refused('reopen_sport_draw', { p_draw_id: draw }, /already been played/);
    await refused('delete_sport_draw', { p_draw_id: draw }, /is confirmed/);
  });

  it('refuses layouts that could not be played', async () => {
    const [a, b, c, d] = entries;
    const cases: [string, unknown, RegExp, Record<string, unknown>?][] = [
      ['KNOCKOUT', [[a, b, c]], /needs 2, 4, 8/], ['KNOCKOUT', [[a, b, null, null]], /at least one entrant/], ['KNOCKOUT', [[a, null]], /at least one entrant/],
      ['KNOCKOUT', [[a, b], [c, d]], /needs 2, 4, 8/], ['KNOCKOUT', [[a, a]], /only once/], ['KNOCKOUT', [[a, squads[0]]], /approved in this division/],
      ['KNOCKOUT', [[a, 'x']], /approved in this division/], ['ROUND_ROBIN', [[a, b], [c]], /at least two/], ['ROUND_ROBIN', [[a, b, null]], /at least two/],
      ['ROUND_ROBIN', [[a, { b }]], /not valid/], ['ROUND_ROBIN', { a }, /not valid/], ['ROUND_ROBIN', [[a, b]], /once or twice/, { p_legs: 3 }], ['SWISS', [[a, b]], /round robin or a knockout/],
    ];
    for (const [format, layout, message, extra] of cases) await refused('save_sport_draw', draft(league, format, layout, extra), message);
  });

  it('checks entries and registration again when confirming', async () => {
    const [a, b, c] = entries;
    const saved = await ok('save_sport_draw', draft(league, 'ROUND_ROBIN', [[a, b, c]]));
    const confirm = { p_draw_id: saved.draw_id, p_expected_version: saved.version };
    await db.query(`update public.sport_competitions set lifecycle = 'REGISTRATION_OPEN' where id = $1`, [league]);
    await refused('confirm_sport_draw', confirm, /Lock registration/);
    await ok('set_sport_entry_status', { p_entry_id: c, p_status: 'DISQUALIFIED', p_seed: null });
    await db.query(`update public.sport_competitions set lifecycle = 'REGISTRATION_LOCKED' where id = $1`, [league]);
    await refused('confirm_sport_draw', confirm, /approved in this division/);
    await ok('delete_sport_draw', { p_draw_id: saved.draw_id });
  });

  it('adds draw matches after ones scheduled by hand, and blocks cancelling a knockout match', async () => {
    const [a, b, c, d] = entries;
    await ok('schedule_sport_fixture', { p_competition_id: league, p_stage_id: null, p_division_key: 'OPEN', p_entrant_a_id: a, p_entrant_b_id: b, p_venue_id: null, p_court: null, p_scheduled_at: null, p_duration_minutes: null, p_display_order: 6, p_expected_schedule_version: (await one<{ s: number }>('select schedule_version s from public.sport_competitions where id = $1', [league])).s, p_idempotency_key: 'by-hand-1' });
    const draw = await confirmed(league, 'KNOCKOUT', [[a, b, c, d]]);
    expect(await all('select display_order from public.sport_fixtures where competition_id = $1 order by 1', [league])).toEqual([6, 7, 8].map(display_order => ({ display_order })));
    const versions = await one<{ s: number }>('select schedule_version s from public.sport_competitions where id = $1', [league]);
    await refused('cancel_sport_fixture', { p_fixture_id: (await spot(draw, 1, 0)).fixture_id, p_reason: 'Rain', p_expected_schedule_version: versions.s, p_expected_row_version: 1 }, /Award a walkover/);
  });

  it('keeps drafts and commands to organisers', async () => {
    const [a, b] = entries;
    const saved = await ok('save_sport_draw', draft(league, 'KNOCKOUT', [[a, b]]));
    const visible = async (account: string) => (await runAs(db, persona(account), `select id from public.sport_draws where competition_id = '${league}'`)).length;
    expect([await visible(OWNER), await visible(OUTSIDER)]).toEqual([1, 0]);
    await refused('save_sport_draw', draft(league, 'ROUND_ROBIN', [[a, b]]), /owner or an organizer/, OUTSIDER);
    await refused('confirm_sport_draw', { p_draw_id: saved.draw_id, p_expected_version: 1 }, /owner or an organizer/, OUTSIDER);
    await refused('delete_sport_draw', { p_draw_id: saved.draw_id }, /owner or an organizer/, OUTSIDER);
    await ok('confirm_sport_draw', { p_draw_id: saved.draw_id, p_expected_version: 1 });
    await refused('reopen_sport_draw', { p_draw_id: saved.draw_id }, /owner or an organizer/, OUTSIDER);
    await refused('plan_sport_draw_match', { p_draw_match_id: (await spot(saved.draw_id, 1, 0)).id, p_venue_id: null, p_court: null, p_scheduled_at: null, p_duration_minutes: null }, /owner or an organizer/, OUTSIDER);
    expect(await visible(OUTSIDER)).toBe(1);
    await expect(runAs(db, persona(OWNER), 'update public.sport_draws set version = 9')).rejects.toThrow(/permission denied/);
    const open = await all<{ name: string }>(`select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where (n.nspname = 'public' and has_function_privilege('anon', p.oid, 'execute') or n.nspname = 'app_private' and has_function_privilege('authenticated', p.oid, 'execute')) and p.proname like '%sport%draw%'`);
    expect(open).toEqual([]);
  });

  it('does not stop a finished competition being deleted', async () => {
    const [a, b, c, d] = entries;
    const draw = await confirmed(league, 'KNOCKOUT', [[a, b, c, d]]);
    await award(draw, 1, 0, a); await award(draw, 1, 1, c); await award(draw, 2, 0, a);
    await db.query('delete from public.sport_fixtures where competition_id = $1', [league]);
    await db.query('delete from public.sport_competitions where id = $1', [league]);
    expect(await all('select 1 from public.sport_draws where competition_id = $1', [league])).toEqual([]);
  });
});
