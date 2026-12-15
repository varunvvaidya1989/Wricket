import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  MATRIX_ROLES, RACQUET_ACCOUNTS, RACQUET_COMPETITIONS, RACQUET_MATCHES, competitionByKey, expectedRacquetAudience, expectedRacquetStreamer,
  racquetPersona, rid, seedRacquetData, type RacquetCompetition,
} from '@/lib/streaming/scale/racquetFixture';
import { SERVICE, applyMigrations, createDbBefore, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';

/**
 * Racquet-sport live video RLS matrix (streaming-tester, badminton v1).
 * Every migration on PGlite. Cricket streams are seeded before
 * 20261216090000_streaming_racquet_sports.sql and their whole audience,
 * report, permission, billing and ops picture is compared before and after
 * it. Then badminton streams are checked for every persona x competition
 * visibility x lifecycle x stream visibility, plus friendlies, reports,
 * billing owner and the one-active-stream rule.
 */

const RACQUET = '20261216090000_streaming_racquet_sports.sql';
const MATCH_STREAM_COLUMNS = 'id, match_id, sport_scoring_match_id, sport, status, visibility, playback_url, replay_url, started_at, ended_at, created_at, end_reason';

// ---------------------------------------------------------------------------
// Cricket "production" data
// ---------------------------------------------------------------------------

const cid = (n: number) => `00000000-0000-4000-8000-${(0x7000 + n).toString(16).padStart(12, '0')}`;
const C = {
  owner: cid(1), scorer: cid(2), teamMember: cid(3), matchFollower: cid(4), tournamentFollower: cid(5), stranger: cid(6), friendlyCreator: cid(7),
} as const;
const cricketPersonas: Persona[] = [{ name: 'guest', account: null, role: 'anon' },
  ...Object.entries(C).map(([name, account]): Persona => ({ name, account, role: 'authenticated' }))];
const TOURNAMENTS = [
  { id: cid(100), visibility: 'PUBLIC', guestViewing: true },
  { id: cid(101), visibility: 'PUBLIC', guestViewing: false },
  { id: cid(102), visibility: 'PRIVATE', guestViewing: false },
] as const;
const TEAM_A = cid(110);
const TEAM_B = cid(111);
/** Two matches (PUBLIC, PRIVATE) per tournament, and two friendlies. */
const CRICKET_MATCHES = [
  ...TOURNAMENTS.flatMap((tournament, index) => [
    { id: cid(200 + index * 2), tournament: tournament.id as string | null, visibility: 'PUBLIC', creator: C.owner as string },
    { id: cid(201 + index * 2), tournament: tournament.id as string | null, visibility: 'PRIVATE', creator: C.owner as string },
  ]),
  { id: cid(210), tournament: null, visibility: 'PUBLIC', creator: C.friendlyCreator },
  { id: cid(211), tournament: null, visibility: 'PRIVATE', creator: C.friendlyCreator },
];
const STREAM_VARIANTS = [
  { visibility: 'PUBLIC', status: 'LIVE' }, { visibility: 'TOURNAMENT', status: 'ENDED' }, { visibility: 'FOLLOWERS', status: 'ENDED' },
] as const;

async function seedCricket(db: PGlite) {
  const q = (value: string | null) => (value === null ? 'null' : `'${value}'`);
  const accounts = Object.values(C);
  await db.exec(`
    insert into auth.users(id) values ${accounts.map(account => `(${q(account)})`).join(', ')};
    insert into public.profiles(id, display_name) values ${accounts.map((account, i) => `(${q(account)}, 'Cricket ${i}')`).join(', ')};
    set session_replication_role = replica;
    insert into public.tournaments(id, name, format, start_date, created_by, visibility, guest_viewing) values
      ${TOURNAMENTS.map((t, i) => `(${q(t.id)}, 'Cup ${i}', 'T20', '2026-12-01', ${q(C.owner)}, '${t.visibility}', ${t.guestViewing})`).join(', ')};
    insert into public.tournament_members(tournament_id, account_id, role, status) values
      ${TOURNAMENTS.map(t => `(${q(t.id)}, ${q(C.scorer)}, 'SCORER', 'ACTIVE')`).join(', ')};
    insert into public.teams(id, tournament_id, name, short_name, color_hex) values
      (${q(TEAM_A)}, ${q(TOURNAMENTS[0].id)}, 'Alpha', 'ALP', '#112233'), (${q(TEAM_B)}, ${q(TOURNAMENTS[0].id)}, 'Beta', 'BET', '#445566');
    insert into public.team_account_members(team_id, account_id, role, status) values (${q(TEAM_A)}, ${q(C.teamMember)}, 'PLAYER', 'ACTIVE');
    insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by) values
      ${CRICKET_MATCHES.map(m => `(${q(m.id)}, ${q(m.tournament)}, ${q(TEAM_A)}, ${q(TEAM_B)}, 'T20', '${m.visibility}', 'IN_PROGRESS', ${q(m.creator)})`).join(', ')};
    insert into public.match_follows(match_id, account_id, status) values
      ${CRICKET_MATCHES.map(m => `(${q(m.id)}, ${q(C.matchFollower)}, 'ACTIVE')`).join(', ')};
    insert into public.tournament_follows(tournament_id, account_id, status) values
      ${TOURNAMENTS.map(t => `(${q(t.id)}, ${q(C.tournamentFollower)}, 'ACTIVE')`).join(', ')};
    set session_replication_role = origin;`);
  // Streams with triggers on (billing owner, end reason), as stream-create writes them.
  let n = 0;
  for (const match of CRICKET_MATCHES) {
    for (const variant of STREAM_VARIANTS) {
      n += 1;
      await db.query(`insert into public.match_streams(id, match_id, status, visibility, provider_input_id, created_by, started_at, ended_at)
        values ($1, $2, $3, $4, $5, $6, now() - interval '1 hour', case when $3 = 'ENDED' then now() else null end)`,
      [cid(300 + n), match.id, variant.status, variant.visibility, `cricketinput${n}`, C.scorer]);
    }
  }
}

/** Everything a cricket viewer, reporter, scorer, stream-create or ops sees. */
async function cricketPicture(db: PGlite) {
  const picture: Record<string, unknown> = {};
  for (const persona of cricketPersonas) {
    picture[`visible:${persona.name}`] = (await runAs<{ id: string }>(db, persona, 'select id from public.match_streams order by id')).map(row => row.id);
    picture[`client-columns:${persona.name}`] = (await runAs(db, persona, `select ${MATCH_STREAM_COLUMNS.replace('sport_scoring_match_id, ', '')} from public.match_streams order by id`)).length;
    if (persona.account) {
      // app_private helpers are not reachable by clients; call them as the owner with the persona's JWT subject.
      picture[`report:${persona.name}`] = (await db.transaction(async tx => {
        await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [persona.account]);
        return (await tx.query<{ id: string; ok: boolean }>('select s.id, app_private.can_report_match_stream(s.id) as ok from public.match_streams s order by s.id')).rows;
      })).filter(row => row.ok).map(row => row.id);
      picture[`stream:${persona.name}`] = [];
      for (const match of CRICKET_MATCHES) {
        const [row] = await runAs<{ ok: boolean }>(db, persona, 'select public.can_stream_cricket_match($1) as ok', [match.id]);
        if (row.ok) (picture[`stream:${persona.name}`] as string[]).push(match.id);
      }
    }
  }
  picture.billing = await Promise.all(CRICKET_MATCHES.map(async match =>
    (await runAs<{ owner: string | null }>(db, SERVICE, 'select public.get_stream_billing_owner($1) as owner', [match.id]))[0].owner));
  picture.rows = (await db.query(`select id, match_id, sport, status, visibility, billing_owner_id, end_reason, provider_input_id, created_by
    from public.match_streams where match_id is not null order by id`)).rows;
  // As the database owner (SQL editor): see the ops-view defect test below for the service role.
  picture.ops = (await db.query(`select stream_id, match_id, tournament_id, match_status, status, visibility, created_by, billing_owner_id,
    owner_allowance_minutes, open_reports, last_error_code from app_private.stream_ops order by stream_id`)).rows;
  return picture;
}

// ---------------------------------------------------------------------------
// Racquet helpers
// ---------------------------------------------------------------------------

let db: PGlite;
let cricketBefore: Record<string, unknown>;
let cricketAfter: Record<string, unknown>;
let counter = 0;

async function addStream(ssm: string, visibility: string, status = 'LIVE', sport = 'BADMINTON') {
  counter += 1;
  const id = rid(2000 + counter);
  await runAs(db, SERVICE, `insert into public.match_streams(id, sport_scoring_match_id, sport, status, visibility, created_by, provider_input_id, started_at, ended_at)
    values ($1, $2, $3, $4, $5, $6, $7, now(), case when $4 in ('ENDED', 'FAILED') then now() else null end)`,
  [id, ssm, sport, status, visibility, RACQUET_ACCOUNTS.owner, `racquetinput${counter}`]);
  return id;
}

/** Every sport-match stream in the matrix: PUBLIC LIVE and TOURNAMENT ENDED per match. */
interface MatrixStream { id: string; label: string; competition?: RacquetCompetition; friendly?: boolean; visibility: 'PUBLIC' | 'TOURNAMENT'; status: string }

async function addMatrixStreams(): Promise<MatrixStream[]> {
  const streams: MatrixStream[] = [];
  const targets = [...RACQUET_COMPETITIONS.map(competition => ({ ssm: competition.ssm, label: competition.key, competition, friendly: false })),
    { ssm: RACQUET_MATCHES.friendly, label: 'friendly', competition: undefined, friendly: true }];
  for (const target of targets) {
    // stream-create never makes a PUBLIC friendly; the read rule must keep one private anyway.
    for (const [visibility, status] of [['PUBLIC', 'LIVE'], ['TOURNAMENT', 'ENDED'], ['TOURNAMENT', 'FAILED']] as const) {
      streams.push({ id: await addStream(target.ssm, visibility, status), label: `${target.label} ${visibility} ${status}`,
        competition: target.competition, friendly: target.friendly, visibility, status });
    }
  }
  return streams;
}

const reportAs = (persona: Persona, streamId: string, reason = 'NOT_THIS_MATCH') => runAs(db, persona,
  `with pgrst_source as (insert into public.stream_reports(stream_id, reason, details)
     select s.stream_id, s.reason, s.details from json_to_record($1::json) as s(stream_id uuid, reason text, details text)
     on conflict (stream_id, reporter_id) do nothing)
   select 1`, [JSON.stringify({ stream_id: streamId, reason, details: null })]);

describe('badminton live video: RLS matrix over all migrations', () => {
  beforeAll(async () => {
    const created = await createDbBefore(RACQUET);
    db = created.db;
    await seedCricket(db);
    cricketBefore = await cricketPicture(db);
    await applyMigrations(db, created.remaining);
    cricketAfter = await cricketPicture(db);
    await seedRacquetData(db);
  }, 300_000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    await db.exec('delete from public.stream_reports; delete from public.match_streams where sport_scoring_match_id is not null;');
  });

  describe('cricket is unchanged by the migration', () => {
    it('keeps every viewer, report, streaming, billing and ops answer identical', () => {
      expect(cricketAfter).toEqual(cricketBefore);
    });

    it('is a non-trivial picture (the guest rule still needs guest_viewing)', () => {
      const publicLive = (index: number) => cid(300 + index * 3 + 1);
      // Guests: only the PUBLIC stream of the PUBLIC match in the guest-viewing tournament.
      expect(cricketBefore['visible:guest']).toEqual([publicLive(0)]);
      // A signed-in stranger: PUBLIC streams of PUBLIC matches in PUBLIC tournaments, and of the public friendly.
      expect(cricketBefore['visible:stranger']).toEqual([publicLive(0), publicLive(2), publicLive(6)]);
      // The match follower sees FOLLOWERS streams; the scorer sees all 18 tournament streams plus the public friendly's PUBLIC one.
      expect((cricketBefore['visible:matchFollower'] as string[]).length).toBeGreaterThan((cricketBefore['visible:stranger'] as string[]).length);
      expect((cricketBefore['visible:scorer'] as string[]).length).toBe(19);
      expect(cricketBefore.billing).toEqual([...Array(6).fill(C.owner), C.friendlyCreator, C.friendlyCreator]);
    });

    it('still lets guests and users read the client columns of cricket rows', async () => {
      const rows = await runAs<{ sport_scoring_match_id: string | null; sport: string }>(db, racquetPersona('guest'),
        `select ${MATCH_STREAM_COLUMNS} from public.match_streams where match_id is not null`);
      expect(rows.length).toBe(1);
      expect(rows[0]).toMatchObject({ sport_scoring_match_id: null, sport: 'CRICKET' });
    });
  });

  describe('who sees a badminton stream', () => {
    it('matches the requirement for every persona, competition visibility and lifecycle, friendly, and stream status', async () => {
      const streams = await addMatrixStreams();
      const mismatches: string[] = [];
      let visibleCount = 0;
      for (const role of MATRIX_ROLES) {
        const visible = new Set((await runAs<{ id: string }>(db, racquetPersona(role),
          `select ${MATCH_STREAM_COLUMNS} from public.match_streams where sport_scoring_match_id is not null`)).map(row => row.id));
        for (const stream of streams) {
          const expected = expectedRacquetAudience(role, stream, stream.visibility);
          if (visible.has(stream.id) !== expected) mismatches.push(`${role} / ${stream.label}: expected ${expected ? 'visible' : 'hidden'}`);
          if (visible.has(stream.id)) visibleCount += 1;
        }
      }
      expect(mismatches).toEqual([]);
      // Sanity: the matrix is neither empty nor full.
      expect(visibleCount).toBeGreaterThan(50);
      expect(visibleCount).toBeLessThan(MATRIX_ROLES.length * streams.length);
    });

    it('lets guests see PUBLIC streams of published-or-later PUBLIC competitions only', async () => {
      const streams = await addMatrixStreams();
      const guestSees = new Set((await runAs<{ id: string }>(db, racquetPersona('guest'), 'select id from public.match_streams')).map(row => row.id));
      expect(streams.filter(stream => guestSees.has(stream.id)).map(stream => stream.label)).toEqual([
        'PUBLIC/PUBLISHED PUBLIC LIVE', 'PUBLIC/LIVE PUBLIC LIVE', 'PUBLIC/COMPLETED PUBLIC LIVE', 'PUBLIC/ARCHIVED PUBLIC LIVE',
      ]);
    });

    it('never shows a FOLLOWERS audience for a sport match (the rule returns false; the table refuses the row)', async () => {
      const call = 'select app_private.can_view_sport_match_stream($1, $2) as visible';
      for (const account of [RACQUET_ACCOUNTS.owner, RACQUET_ACCOUNTS.matchPlayer, null]) {
        const result = await db.transaction(async tx => {
          await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [account ?? '']);
          return (await tx.query<{ visible: boolean }>(call, [competitionByKey('PUBLIC/LIVE').ssm, 'FOLLOWERS'])).rows[0].visible;
        });
        expect(result).toBe(false);
      }
      await expect(addStream(competitionByKey('PUBLIC/LIVE').ssm, 'FOLLOWERS')).rejects.toThrow(/match_streams_racquet_no_followers/);
    });

    it('does not let a guest read server-only columns', async () => {
      await addStream(competitionByKey('PUBLIC/LIVE').ssm, 'PUBLIC');
      for (const column of ['billing_owner_id', 'provider_input_id', 'created_by', 'recording_id']) {
        await expect(runAs(db, racquetPersona('guest'), `select ${column} from public.match_streams`)).rejects.toThrow(/permission denied/);
      }
    });
  });

  describe('who may stream a badminton match', () => {
    it('is the scorers: managers, the fixture official, the friendly creator', async () => {
      const mismatches: string[] = [];
      const targets = [...RACQUET_COMPETITIONS.map(competition => ({ ssm: competition.ssm, label: competition.key, friendly: false })),
        { ssm: RACQUET_MATCHES.friendly, label: 'friendly', friendly: true }];
      for (const role of MATRIX_ROLES.filter(role => role !== 'guest')) {
        for (const target of targets) {
          const [row] = await runAs<{ ok: boolean }>(db, racquetPersona(role), 'select public.can_stream_sport_match($1) as ok', [target.ssm]);
          if (row.ok !== expectedRacquetStreamer(role, target)) mismatches.push(`${role} / ${target.label}`);
        }
      }
      expect(mismatches).toEqual([]);
      await expect(runAs(db, racquetPersona('guest'), 'select public.can_stream_sport_match($1)', [RACQUET_MATCHES.friendly])).rejects.toThrow(/permission denied/);
    });
  });

  describe('reports', () => {
    it('accept NOT_THIS_MATCH from exactly the people who can see the stream', async () => {
      const streams = (await addMatrixStreams()).filter(stream => stream.status === 'LIVE' || stream.label === 'friendly TOURNAMENT ENDED');
      const mismatches: string[] = [];
      for (const role of MATRIX_ROLES.filter(role => role !== 'guest')) {
        for (const stream of streams) {
          const expected = expectedRacquetAudience(role, stream, stream.visibility);
          const accepted = await reportAs(racquetPersona(role), stream.id).then(() => true, (error: Error) => {
            if (!/row-level security/.test(error.message)) throw error;
            return false;
          });
          if (accepted !== expected) mismatches.push(`${role} / ${stream.label}: expected ${expected ? 'accepted' : 'refused'}`);
        }
      }
      expect(mismatches).toEqual([]);
      const stored = await db.query<{ reason: string; n: number }>('select reason, count(*)::int as n from public.stream_reports group by reason');
      expect(stored.rows.map(row => row.reason)).toEqual(['NOT_THIS_MATCH']);
    });

    it('refuse guests, repeat reports are ignored, and unknown reasons fail the check', async () => {
      const stream = await addStream(competitionByKey('PUBLIC/LIVE').ssm, 'PUBLIC');
      await expect(reportAs(racquetPersona('guest'), stream)).rejects.toThrow(/permission denied/);
      await reportAs(racquetPersona('stranger'), stream);
      await reportAs(racquetPersona('stranger'), stream, 'OTHER');
      expect((await db.query('select reason from public.stream_reports')).rows).toEqual([{ reason: 'NOT_THIS_MATCH' }]);
      await expect(reportAs(racquetPersona('entrant'), stream, 'NOT_BADMINTON')).rejects.toThrow(/stream_reports_reason_allowed/);
      // A reporter cannot file in someone else's name.
      await expect(runAs(db, racquetPersona('opponent'), 'insert into public.stream_reports(stream_id, reason, reporter_id) values ($1, $2, $3)',
        [stream, 'OTHER', RACQUET_ACCOUNTS.stranger])).rejects.toThrow(/permission denied|row-level security/);
    });
  });

  describe('billing owner', () => {
    it('is the competition owner for every competition match and the creator for a friendly, whatever the writer sends', async () => {
      const streams = await addMatrixStreams();
      const rows = (await db.query<{ id: string; billing_owner_id: string }>('select id, billing_owner_id from public.match_streams where sport_scoring_match_id is not null')).rows;
      const owners = new Map(rows.map(row => [row.id, row.billing_owner_id]));
      for (const stream of streams) {
        expect(owners.get(stream.id), stream.label).toBe(stream.friendly ? RACQUET_ACCOUNTS.friendlyCreator : RACQUET_ACCOUNTS.owner);
      }
      const forced = await runAs<{ billing_owner_id: string }>(db, SERVICE, `insert into public.match_streams(sport_scoring_match_id, sport, visibility, billing_owner_id)
        values ($1, 'BADMINTON', 'TOURNAMENT', $2) returning billing_owner_id`, [RACQUET_MATCHES.scheduledFriendly, RACQUET_ACCOUNTS.stranger]);
      expect(forced[0].billing_owner_id).toBe(RACQUET_ACCOUNTS.friendlyCreator);
    });

    it('follows a change of competition owner, through the row and the service RPC', async () => {
      const competition = competitionByKey('PRIVATE/LIVE');
      await db.query('update public.sport_competitions set owner_account_id = $1 where id = $2', [RACQUET_ACCOUNTS.otherOwner, competition.id]);
      try {
        const stream = await addStream(competition.ssm, 'TOURNAMENT');
        expect((await db.query('select billing_owner_id from public.match_streams where id = $1', [stream])).rows).toEqual([{ billing_owner_id: RACQUET_ACCOUNTS.otherOwner }]);
        expect((await runAs<{ owner: string }>(db, SERVICE, 'select public.get_stream_billing_owner_for_sport($1) as owner', [competition.ssm]))[0].owner)
          .toBe(RACQUET_ACCOUNTS.otherOwner);
        await expect(runAs(db, racquetPersona('otherOwner'), 'select public.get_stream_billing_owner_for_sport($1)', [competition.ssm])).rejects.toThrow(/permission denied/);
      } finally {
        await db.query('update public.sport_competitions set owner_account_id = $1 where id = $2', [RACQUET_ACCOUNTS.owner, competition.id]);
      }
    });
  });

  describe('ops view', () => {
    // DEFECT (stage 1, carried into the racquet view): app_private.stream_allowance_minutes and
    // stream_minutes_used are revoked from public and never granted to service_role, so the
    // service role (docs/streaming/backend-setup.md "Ops view") cannot read the two usage
    // columns. Selecting other columns works because the view prunes them. Lead to fix in a migration.
    it('lets the service role read every column, including the owner usage', async () => {
      await addStream(competitionByKey('PUBLIC/LIVE').ssm, 'PUBLIC');
      const rows = await runAs(db, SERVICE, 'select * from app_private.stream_ops');
      expect(rows.length).toBeGreaterThan(0);
    });

    it('lists racquet streams next to cricket ones for the database owner', async () => {
      const stream = await addStream(competitionByKey('PUBLIC/LIVE').ssm, 'PUBLIC');
      const rows = (await db.query<{ stream_id: string; sport: string; owner_allowance_minutes: number; sport_match_label: string }>(
        'select stream_id, sport, owner_allowance_minutes, sport_match_label from app_private.stream_ops')).rows;
      expect(rows.find(row => row.stream_id === stream)).toMatchObject({ sport: 'BADMINTON', sport_match_label: 'Match Player vs Opponent' });
      expect(rows.filter(row => row.sport === 'CRICKET').length).toBeGreaterThan(0);
    });
  });

  describe('one active stream per sport match', () => {
    it('refuses a second CREATED, LIVE or RECONNECTING stream, and frees the match when it ends', async () => {
      const ssm = competitionByKey('PUBLIC/LIVE').ssm;
      const first = await addStream(ssm, 'PUBLIC', 'CREATED');
      for (const status of ['CREATED', 'LIVE', 'RECONNECTING']) {
        await expect(addStream(ssm, 'TOURNAMENT', status)).rejects.toMatchObject({ code: '23505' });
      }
      // Ended and failed history rows never block.
      await addStream(ssm, 'PUBLIC', 'ENDED');
      await addStream(ssm, 'PUBLIC', 'FAILED');
      // Other sport matches are independent, and so is a cricket match.
      await addStream(competitionByKey('PUBLIC/PUBLISHED').ssm, 'PUBLIC', 'LIVE');
      await db.query(`update public.match_streams set status = 'ENDED', ended_at = now() where id = $1`, [first]);
      expect((await db.query<{ end_reason: string }>('select end_reason from public.match_streams where id = $1', [first])).rows[0].end_reason).toBe('USER');
      await addStream(ssm, 'TOURNAMENT', 'LIVE');
    });

    it('keeps blocking after an admin takedown until moderation clears it', async () => {
      const ssm = RACQUET_MATCHES.friendly;
      const first = await addStream(ssm, 'TOURNAMENT', 'LIVE');
      await db.query(`update public.match_streams set status = 'ENDED', ended_at = now(), end_reason = 'ADMIN' where id = $1`, [first]);
      await expect(addStream(ssm, 'TOURNAMENT', 'CREATED')).rejects.toMatchObject({ code: '23505' });
      await db.query('update public.match_streams set moderation_cleared_at = now() where id = $1', [first]);
      await addStream(ssm, 'TOURNAMENT', 'CREATED');
    });
  });
});
