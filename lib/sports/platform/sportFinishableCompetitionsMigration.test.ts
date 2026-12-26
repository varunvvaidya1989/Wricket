import type { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { applyMigrations, createDbBefore, RestClient, type Persona } from '@/lib/streaming/scale/stage1Db';

/**
 * Runs the real commands an organiser and a scorer use, over every migration,
 * from an unplayed fixture to the final table.
 */

const MIGRATION = '20261224090000_finishable_sport_competitions.sql';
const id = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`;

const ACCOUNTS = { owner: id(1), official: id(2), outsider: id(3), p1: id(11), p2: id(12), p3: id(13), p4: id(14) };
const profileOf = (account: string) => account.replace(/^0{8}/, '10000000');
const persona = (name: keyof typeof ACCOUNTS): Persona => ({ name, account: ACCOUNTS[name], role: 'authenticated' });

const LEAGUE = id(100);
const [E1, E2, E3, E4] = [id(111), id(112), id(113), id(114)];
const LEAGUE_FIXTURES = Array.from({ length: 12 }, (_, index) => id(200 + index));
const CUP = id(300);
const [SQUAD_A, SQUAD_B] = [id(311), id(312)];
const TIES = Array.from({ length: 5 }, (_, index) => id(400 + index));
const rubber = (tie: number, order: number) => id(500 + tie * 10 + order);

let db: PGlite;
const as = (name: keyof typeof ACCOUNTS) => new RestClient(db, persona(name));

async function ok(name: keyof typeof ACCOUNTS, rpc: string, args: Record<string, unknown>) {
  const { data, error } = await as(name).rpc(rpc, args);
  expect(error, `${rpc} as ${name}`).toBeNull();
  return data;
}
async function refused(name: keyof typeof ACCOUNTS, rpc: string, args: Record<string, unknown>, message: RegExp) {
  expect((await as(name).rpc(rpc, args)).error?.message ?? 'was allowed').toMatch(message);
}

/** A scoring device: opens the match, holds its lease and appends events in order. */
async function scorer(fixture: string, rubberId: string | null = null, name: keyof typeof ACCOUNTS = 'owner') {
  const match = String(await ok(name, 'prepare_sport_fixture_scoring', { p_fixture_id: fixture, p_fixture_match_id: rubberId, p_rules_snapshot: {} }));
  return { match, ...(await device(match, name)) };
}
async function device(match: string, name: keyof typeof ACCOUNTS = 'owner') {
  const lease = await ok(name, 'acquire_sport_scoring_lease', { p_scoring_match_id: match, p_device_id: 'test-device-1' });
  const args = async (kind: string, payload: Record<string, unknown>, reverses: string | null = null) => ({
    p_scoring_match_id: match, p_client_event_id: randomUUID(), p_lease_token: lease.lease_token, p_kind: kind, p_payload: payload,
    p_expected_sequence: (await one<{ s: number }>('select current_sequence s from public.sport_scoring_matches where id = $1', [match])).s,
    p_reverses_client_event_id: reverses,
  });
  return {
    append: async (kind: string, payload: Record<string, unknown> = {}, reverses: string | null = null) =>
      ok(name, 'append_sport_scoring_event', await args(kind, payload, reverses)),
    args,
  };
}
async function one<T>(sql: string, params: unknown[] = []): Promise<T> { return (await db.query<T>(sql, params)).rows[0]; }
const matchRow = (match: string) => one<{ status: string; outcome: string | null; winner_side: number | null }>(
  'select status, outcome, winner_side from public.sport_scoring_matches where id = $1', [match]);
const table = async (competition: string) => Object.fromEntries((await db.query<{ entry_id: string }>(
  'select entry_id, rank, played, won, drawn, lost, points, rubbers_won, rubbers_lost from public.sport_competition_standings where competition_id = $1', [competition],
)).rows.map(({ entry_id, ...row }) => [entry_id, row]));
const finalPoint = (side: 0 | 1, entry: string) => ({ winner: side, headline_score: '2-0', completion: { winner_side: side, winner_entry_id: entry, headline_score: '2-0' } });

/** Locks lineups for both squads and starts the tie, as the organiser does. */
async function startTie(tie: number) {
  await lockLineups(tie);
  await ok('owner', 'start_sport_team_tie', { p_fixture_id: TIES[tie], p_reason: null });
}
async function lockLineups(tie: number) {
  const rubbers = (await db.query<{ id: string; match_format: string }>('select id, match_format from public.sport_fixture_matches where fixture_id = $1 order by display_order', [TIES[tie]])).rows;
  for (const item of rubbers) {
    for (const [entry, players] of [[SQUAD_A, [ACCOUNTS.p1, ACCOUNTS.p2]], [SQUAD_B, [ACCOUNTS.p3, ACCOUNTS.p4]]] as const) {
      await ok('owner', 'override_sport_team_tie_lineup', {
        p_fixture_match_id: item.id, p_entry_id: entry, p_expected_version: 0, p_reason: 'Test lineup',
        p_player_profile_ids: `{${players.slice(0, item.match_format === 'SINGLES' ? 1 : 2).map(profileOf).join(',')}}`,
      });
    }
  }
}

describe('finishing non-cricket competitions', () => {
  beforeAll(async () => {
    const before = await createDbBefore(MIGRATION);
    db = before.db;
    const players = [ACCOUNTS.p1, ACCOUNTS.p2, ACCOUNTS.p3, ACCOUNTS.p4];
    const accounts = Object.entries(ACCOUNTS);
    await db.exec(`
      insert into auth.users(id) values ${accounts.map(([, account]) => `('${account}')`).join(', ')};
      insert into public.profiles(id, display_name) values ${accounts.map(([name, account]) => `('${account}', 'Member ${name}')`).join(', ')};
      set session_replication_role = replica;
      insert into public.account_sports(account_id, sport_id, access_status)
        select a::uuid, s.id, 'ACTIVE' from unnest(array[${accounts.map(([, account]) => `'${account}'`).join(', ')}]) a, public.sports s where s.code = 'BADMINTON';
      insert into public.sport_profiles(id, account_id, sport_id, display_name, status)
        select p.profile::uuid, p.account::uuid, s.id, p.name, 'ACTIVE' from (values ${players.map((account, index) => `('${profileOf(account)}', '${account}', 'Player ${index + 1}')`).join(', ')}) p(profile, account, name),
        public.sports s where s.code = 'BADMINTON';
      insert into public.sport_competitions(id, sport_id, kind, name, visibility, lifecycle, owner_account_id)
        select c.id::uuid, s.id, c.kind::public.sport_competition_kind, c.name, 'PRIVATE', 'PUBLISHED', '${ACCOUNTS.owner}'
        from (values ('${LEAGUE}', 'LEAGUE', 'Club league'), ('${CUP}', 'TOURNAMENT', 'Club cup')) c(id, kind, name), public.sports s where s.code = 'BADMINTON';
      insert into public.sport_competition_points_rules(competition_id, win_points, draw_points, loss_points, walkover_points)
        values ('${LEAGUE}', 3, 1, 0, 2), ('${CUP}', 3, 1, 0, 2);
      insert into public.sport_competition_team_tie_rules(competition_id, max_rubbers_per_player, allow_singles_and_doubles) values ('${CUP}', 5, true);
      insert into public.sport_competition_entries(id, competition_id, entry_kind, status, accepted_at, approved_at) values
        ${[E1, E2, E3, E4].map(entry => `('${entry}', '${LEAGUE}', 'PLAYER', 'APPROVED', now(), now())`).join(', ')},
        ('${SQUAD_A}', '${CUP}', 'SQUAD', 'APPROVED', now(), now()), ('${SQUAD_B}', '${CUP}', 'SQUAD', 'APPROVED', now(), now());
      insert into public.sport_league_players(entry_id, competition_id, division_key, sport_profile_id, display_name_snapshot) values
        ${[E1, E2, E3, E4].map((entry, index) => `('${entry}', '${LEAGUE}', 'OPEN', '${profileOf(players[index])}', 'Player ${index + 1}')`).join(', ')};
      insert into public.sport_tournament_squads(entry_id, competition_id, division_key, source_team_id, name_snapshot, captain_account_id, roster_locked_at) values
        ('${SQUAD_A}', '${CUP}', 'OPEN', gen_random_uuid(), 'Squad A', '${ACCOUNTS.p1}', now()), ('${SQUAD_B}', '${CUP}', 'OPEN', gen_random_uuid(), 'Squad B', '${ACCOUNTS.p3}', now());
      insert into public.sport_squad_members(squad_entry_id, sport_profile_id, display_name_snapshot, status, eligibility, accepted_at, approved_at) values
        ${players.map((account, index) => `('${index < 2 ? SQUAD_A : SQUAD_B}', '${profileOf(account)}', 'Player ${index + 1}', 'APPROVED', '["SINGLES","DOUBLES"]', now(), now())`).join(', ')};
      insert into public.sport_fixtures(id, competition_id, entrant_a_id, entrant_b_id, display_order, idempotency_key, created_by) values
        ${LEAGUE_FIXTURES.map((fixture, index) => `('${fixture}', '${LEAGUE}', '${E1}', '${E2}', ${index}, 'league-key-${index}', '${ACCOUNTS.owner}')`).join(', ')},
        ${TIES.map((tie, index) => `('${tie}', '${CUP}', '${SQUAD_A}', '${SQUAD_B}', ${index}, 'cup-tie-key-${index}', '${ACCOUNTS.owner}')`).join(', ')};
      insert into public.sport_fixture_matches(id, competition_id, fixture_id, display_order, match_format, label) values
        ${TIES.flatMap((tie, index) => [0, 1, 2].map(order => `('${rubber(index, order)}', '${CUP}', '${tie}', ${order}, '${order === 1 ? 'DOUBLES' : 'SINGLES'}', 'Rubber ${order + 1}')`)).join(', ')};
      insert into public.sport_fixture_officials(fixture_id, competition_id, account_id, display_name_snapshot, role, assigned_by)
        values ('${LEAGUE_FIXTURES[5]}', '${LEAGUE}', '${ACCOUNTS.official}', 'Official', 'REFEREE', '${ACCOUNTS.owner}');
      set session_replication_role = origin;`);
    // A match finished by today's app, before the update: result saved, table never refreshed.
    const old = await scorer(LEAGUE_FIXTURES[0]);
    await old.append('POINT', { winner: 1 });
    await old.append('COMPLETED', { winner_side: 1, winner_entry_id: E2 });
    expect(await table(LEAGUE)).toEqual({});
    // Rebuilding by hand did not help the players: names were read as profile ids.
    expect(await ok('owner', 'rebuild_sport_player_statistics', { p_competition_id: LEAGUE })).toMatchObject({ player_rows: 0 });
    await applyMigrations(db, before.remaining);
  }, 300_000);

  afterAll(async () => { await db?.close(); });

  it('brings results recorded before the update into the table', async () => {
    const rows = await table(LEAGUE);
    expect(rows[E2]).toMatchObject({ rank: 1, played: 1, won: 1, points: 3 });
    expect(rows[E1]).toMatchObject({ played: 1, lost: 1, points: 0 });
    expect(rows[E3]).toMatchObject({ played: 0, rank: 2 });
    expect(rows[E4]).toMatchObject({ played: 0, rank: 2 });
    expect(await one('select matches_played, wins from public.sport_player_statistics where sport_profile_id = $1', [profileOf(ACCOUNTS.p2)])).toEqual({ matches_played: 1, wins: 1 });
  });

  it('saves the winning point and the result in one step and refreshes the table', async () => {
    const live = await scorer(LEAGUE_FIXTURES[1]);
    const before = (await table(LEAGUE))[E1] as unknown as { points: number };
    expect(await live.append('POINT', { winner: 0 })).toMatchObject({ completed: false, sequence: 1 });
    expect(await live.append('POINT', finalPoint(0, E1))).toMatchObject({ completed: true, sequence: 3 });
    expect(await matchRow(live.match)).toEqual({ status: 'COMPLETED', outcome: 'SCORED', winner_side: 0 });
    expect((await table(LEAGUE))[E1]).toMatchObject({ points: before.points + 3 });
    const events = (await db.query('select kind, payload from public.sport_scoring_events where scoring_match_id = $1 order by sequence', [live.match])).rows;
    expect(events).toMatchObject([{ kind: 'POINT' }, { kind: 'POINT' }, { kind: 'COMPLETED', payload: { winner_side: 0, winner_entry_id: E1 } }]);
    expect(events[1]).not.toMatchObject({ payload: { completion: expect.anything() } });
  });

  it('saves neither the point nor the result when the result is refused', async () => {
    const live = await scorer(LEAGUE_FIXTURES[2]);
    await refused('owner', 'append_sport_scoring_event', await live.args('POINT', finalPoint(0, E3)), /fixture entrant/);
    expect(await one('select count(*)::int c from public.sport_scoring_events where scoring_match_id = $1', [live.match])).toEqual({ c: 0 });
    expect((await matchRow(live.match)).status).toBe('LIVE');
    // The older two-step completion still works.
    await live.append('POINT', { winner: 1 });
    await live.append('COMPLETED', { winner_side: 1, winner_entry_id: E2 });
    expect(await matchRow(live.match)).toEqual({ status: 'COMPLETED', outcome: 'SCORED', winner_side: 1 });
  });

  it('gives the match to the opponent when a side retires', async () => {
    const live = await scorer(LEAGUE_FIXTURES[3]);
    await live.append('POINT', { winner: 0 });
    await refused('owner', 'append_sport_scoring_event', await live.args('RETIREMENT', {}), /Name the side/);
    await live.append('RETIREMENT', { winner_side: 1 });
    expect(await matchRow(live.match)).toEqual({ status: 'COMPLETED', outcome: 'RETIREMENT', winner_side: 1 });
    expect(await one('select winner_entry_id, outcome from public.sport_fixture_results where fixture_id = $1', [LEAGUE_FIXTURES[3]])).toEqual({ winner_entry_id: E2, outcome: 'RETIREMENT' });
    expect(await one('select sum(retirements)::int r from public.sport_player_statistics where competition_id = $1', [LEAGUE])).toEqual({ r: 2 });
  });

  it('awards walkover points for a match nobody played, and can take them back', async () => {
    const before = (await table(LEAGUE))[E1] as unknown as { points: number; played: number };
    const target = { p_fixture_id: LEAGUE_FIXTURES[4], p_fixture_match_id: null };
    await refused('outsider', 'award_sport_fixture', { ...target, p_winner_entry_id: E1, p_reason: 'No show' }, /Only an assigned official/);
    await refused('owner', 'award_sport_fixture', { ...target, p_winner_entry_id: E3, p_reason: 'No show' }, /two entrants/);
    await ok('owner', 'award_sport_fixture', { ...target, p_winner_entry_id: E1, p_reason: 'No show' });
    expect((await table(LEAGUE))[E1]).toMatchObject({ points: before.points + 2, played: before.played + 1 });
    await refused('owner', 'award_sport_fixture', { ...target, p_winner_entry_id: E2, p_reason: 'No show' }, /already has a result/);
    await refused('owner', 'prepare_sport_fixture_scoring', { ...target, p_rules_snapshot: {} }, /already has a result/);
    await ok('owner', 'clear_sport_fixture_result', { ...target, p_reason: 'They arrived' });
    expect((await table(LEAGUE))[E1]).toMatchObject(before);
    await scorer(LEAGUE_FIXTURES[4]);
  });

  it('lets the assigned official end the match from the scoring screen', async () => {
    const live = await scorer(LEAGUE_FIXTURES[5], null, 'official');
    await live.append('WALKOVER', { winner_side: 0 });
    expect(await matchRow(live.match)).toMatchObject({ outcome: 'WALKOVER', winner_side: 0 });
    await refused('outsider', 'reopen_sport_scoring_match', { p_scoring_match_id: live.match, p_reason: 'Mistake' }, /Only an assigned official/);
  });

  it('reopens a result entered by mistake so the last point can be undone', async () => {
    const before = await table(LEAGUE);
    const live = await scorer(LEAGUE_FIXTURES[6]);
    await live.append('POINT', finalPoint(0, E1));
    await ok('owner', 'reopen_sport_scoring_match', { p_scoring_match_id: live.match, p_reason: 'Wrong side tapped' });
    expect(await matchRow(live.match)).toEqual({ status: 'LIVE', outcome: null, winner_side: null });
    const strip = (rows: object) => JSON.parse(JSON.stringify(rows));
    expect(strip(await table(LEAGUE))).toEqual(strip(before));
    expect(await one('select reason, revised_winner_entry_id from public.sport_result_revisions where scoring_match_id = $1', [live.match])).toEqual({ reason: 'Wrong side tapped', revised_winner_entry_id: null });
    const point = await one<{ c: string }>("select client_event_id c from public.sport_scoring_events where scoring_match_id = $1 and kind = 'POINT'", [live.match]);
    const again = await device(live.match);
    await again.append('UNDO', {}, point.c);
    await again.append('POINT', finalPoint(1, E2));
    expect(await matchRow(live.match)).toMatchObject({ status: 'COMPLETED', winner_side: 1 });
    // The earlier revision must not override the replayed result.
    expect(await one('select wins, losses from public.sport_player_statistics where sport_profile_id = $1', [profileOf(ACCOUNTS.p1)])).toEqual({ wins: 1, losses: 4 });
  });

  it('leaves an abandoned match undecided until it is resumed or awarded', async () => {
    const before = (await table(LEAGUE))[E1];
    const live = await scorer(LEAGUE_FIXTURES[7]);
    await live.append('POINT', { winner: 0 });
    await refused('owner', 'award_sport_fixture', { p_fixture_id: LEAGUE_FIXTURES[7], p_fixture_match_id: null, p_winner_entry_id: E1, p_reason: 'Rain' }, /being scored/);
    await live.append('ABANDONED', { reason: 'Rain' });
    expect(await table(LEAGUE).then(rows => rows[E1])).toEqual(before);
    await ok('owner', 'award_sport_fixture', { p_fixture_id: LEAGUE_FIXTURES[7], p_fixture_match_id: null, p_winner_entry_id: E1, p_reason: 'Rain' });
    expect(await matchRow(live.match)).toEqual({ status: 'COMPLETED', outcome: 'AWARDED', winner_side: 0 });
    // Awarded matches earn full win points, not walkover points.
    expect((await table(LEAGUE))[E1]).toMatchObject({ points: (before as unknown as { points: number }).points + 3 });
  });

  it('corrects a winner in the table and the statistics', async () => {
    const live = await scorer(LEAGUE_FIXTURES[8]);
    await live.append('POINT', finalPoint(0, E1));
    await ok('owner', 'correct_sport_scoring_result', { p_scoring_match_id: live.match, p_winner_entry_id: E2, p_reason: 'Scoresheet check' });
    expect(await matchRow(live.match)).toMatchObject({ winner_side: 1 });
  });

  it('drops a cancelled fixture from the table', async () => {
    const live = await scorer(LEAGUE_FIXTURES[9]);
    await live.append('POINT', finalPoint(0, E1));
    const played = async () => ((await table(LEAGUE))[E1] as unknown as { played: number }).played;
    const count = await played();
    const { v } = await one<{ v: number }>('select schedule_version v from public.sport_competitions where id = $1', [LEAGUE]);
    await ok('owner', 'cancel_sport_fixture', { p_fixture_id: LEAGUE_FIXTURES[9], p_reason: 'Scheduled twice', p_expected_schedule_version: v, p_expected_row_version: 1 });
    expect(await played()).toBe(count - 1);
  });

  it('puts a clinched tie in the table and counts doubles players', async () => {
    await startTie(0);
    const first = await scorer(TIES[0], rubber(0, 0));
    await first.append('POINT', finalPoint(0, SQUAD_A));
    expect((await table(CUP))[SQUAD_A]).toMatchObject({ played: 0, rubbers_won: 1 });
    const doubles = await scorer(TIES[0], rubber(0, 1));
    await doubles.append('POINT', finalPoint(0, SQUAD_A));
    expect(await one('select status from public.sport_team_tie_states where fixture_id = $1', [TIES[0]])).toEqual({ status: 'CLINCHED' });
    expect((await table(CUP))[SQUAD_A]).toMatchObject({ played: 1, won: 1, points: 3, rubbers_won: 2 });
    expect((await table(CUP))[SQUAD_B]).toMatchObject({ played: 1, lost: 1, rubbers_lost: 2 });
    expect(await one('select matches_played, wins from public.sport_partnership_statistics where player_a_profile_id = $1', [profileOf(ACCOUNTS.p1)])).toEqual({ matches_played: 1, wins: 1 });
  });

  it('takes a tie back out of the table when its deciding rubber is reopened', async () => {
    const { id: match } = await one<{ id: string }>('select id from public.sport_scoring_matches where fixture_match_id = $1', [rubber(0, 1)]);
    await ok('owner', 'clear_sport_fixture_result', { p_fixture_id: TIES[0], p_fixture_match_id: rubber(0, 1), p_reason: 'Wrong score' });
    expect(await matchRow(match)).toMatchObject({ status: 'LIVE' });
    expect((await table(CUP))[SQUAD_A]).toMatchObject({ played: 0, rubbers_won: 1 });
    await (await device(match)).append('RETIREMENT', { winner_side: 0 });
    // A dead rubber can still be awarded after the tie is decided.
    await ok('owner', 'award_sport_fixture', { p_fixture_id: TIES[0], p_fixture_match_id: rubber(0, 2), p_winner_entry_id: SQUAD_B, p_reason: 'Not played' });
    expect(await one('select status, winner_entry_id from public.sport_team_tie_states where fixture_id = $1', [TIES[0]])).toEqual({ status: 'COMPLETED', winner_entry_id: SQUAD_A });
  });

  it('awards a whole tie when a squad does not turn up', async () => {
    const target = { p_fixture_id: TIES[1], p_fixture_match_id: null };
    const before = (await table(CUP))[SQUAD_B] as unknown as { points: number };
    await ok('owner', 'award_sport_fixture', { ...target, p_winner_entry_id: SQUAD_B, p_reason: 'Squad A absent' });
    expect((await table(CUP))[SQUAD_B]).toMatchObject({ points: before.points + 2 });
    await lockLineups(1);
    await refused('owner', 'start_sport_team_tie', { p_fixture_id: TIES[1], p_reason: null }, /decided by walkover/);
    await ok('owner', 'clear_sport_fixture_result', { ...target, p_reason: 'They arrived late' });
    await ok('owner', 'start_sport_team_tie', { p_fixture_id: TIES[1], p_reason: null });
    expect(await one('select status from public.sport_team_tie_states where fixture_id = $1', [TIES[1]])).toEqual({ status: 'IN_PROGRESS' });
  });

  it('keeps results safe from match-list edits, but still deletes a fixture whole', async () => {
    const versions = async (tie: string) => one<{ s: number; r: number }>('select c.schedule_version s, f.row_version r from public.sport_fixtures f join public.sport_competitions c on c.id = f.competition_id where f.id = $1', [tie]);
    const edit = async (tie: string) => { const { s, r } = await versions(tie); return { p_fixture_id: tie, p_matches: '[{"format":"SINGLES","label":"Only"}]', p_expected_schedule_version: s, p_expected_row_version: r }; };
    await refused('owner', 'update_sport_team_tie_matches', await edit(TIES[0]), /has started/);
    await ok('owner', 'update_sport_team_tie_matches', await edit(TIES[3]));
    await db.query('delete from public.sport_fixtures where id = $1', [TIES[1]]);
    expect(await one('select count(*)::int c from public.sport_fixture_matches where fixture_id = $1', [TIES[1]])).toEqual({ c: 0 });
  });

  it('counts my friendly and competition matches by player, not by name', async () => {
    const mine = await ok('p3', 'list_my_sport_statistics', {});
    expect(mine).toEqual([{ sport_code: 'BADMINTON', matches_played: 2, wins: 0, losses: 2 }]);
  });

  it('refuses result changes once a competition is archived', async () => {
    await db.query("update public.sport_competitions set lifecycle = 'ARCHIVED' where id = $1", [LEAGUE]);
    await refused('owner', 'award_sport_fixture', { p_fixture_id: LEAGUE_FIXTURES[10], p_fixture_match_id: null, p_winner_entry_id: E1, p_reason: 'No show' }, /only while a competition is/);
  });

  it('keeps the internal commands out of reach of clients', async () => {
    const rows = (await db.query<{ f: string }>(`select p.proname f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'app_private' and p.proname = any($1) and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))`,
    [['write_sport_competition_standings', 'write_sport_player_statistics', 'refresh_sport_competition_results', 'write_sport_rubber_result', 'finish_sport_scoring_match', 'award_sport_fixture', 'clear_sport_fixture_result', 'reopen_sport_scoring_match']])).rows;
    expect(rows).toEqual([]);
    for (const command of ['award_sport_fixture(uuid,uuid,uuid,text)', 'clear_sport_fixture_result(uuid,uuid,text)', 'reopen_sport_scoring_match(uuid,text)']) {
      expect(await one("select has_function_privilege('anon', $1, 'execute') a, has_function_privilege('authenticated', $1, 'execute') u", [`public.${command}`])).toEqual({ a: false, u: true });
    }
  });
});
