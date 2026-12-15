import type { PGlite } from '@electric-sql/pglite';

import type { Persona } from './stage1Db';

/**
 * Badminton competition and friendly data for the racquet-sport live video
 * tests (streaming-tester). Seeded with triggers off
 * (session_replication_role = replica), like
 * lib/streaming/streaming-racquet-migration.test.ts: only the rows and
 * columns the streaming rules read matter, not the competition workflow.
 *
 * Every competition has the same people in the same roles, so one persona
 * list covers the whole visibility x lifecycle matrix:
 * - owner: owns every competition; organiser: ACTIVE organiser access;
 *   revokedOrganiser: REVOKED access (a stranger as far as streams go);
 * - official: official of the streamed match's fixture; compOfficial: official
 *   of another fixture in the same competition;
 * - entrant: league player of an entry that is not in the match;
 *   squadMember: member of a tournament squad entry;
 * - matchPlayer and opponent: the two players of the match;
 * - stranger: signed in, no relation; guest: signed out.
 * The friendly (no competition) belongs to friendlyCreator, against friendlyPlayer.
 */

export const rid = (n: number) => `00000000-0000-4000-8000-${(0x5000 + n).toString(16).padStart(12, '0')}`;

export const RACQUET_ACCOUNTS = {
  owner: rid(1), organiser: rid(2), revokedOrganiser: rid(3), official: rid(4), compOfficial: rid(5),
  entrant: rid(6), squadMember: rid(7), matchPlayer: rid(8), opponent: rid(9), stranger: rid(10),
  friendlyCreator: rid(11), friendlyPlayer: rid(12), otherOwner: rid(13),
} as const;
export type RacquetRole = keyof typeof RACQUET_ACCOUNTS | 'guest';

export const racquetPersona = (role: RacquetRole): Persona => role === 'guest'
  ? { name: 'guest', account: null, role: 'anon' }
  : { name: role, account: RACQUET_ACCOUNTS[role], role: 'authenticated' };

/** Everyone the matrix checks, guest first. */
export const MATRIX_ROLES: readonly RacquetRole[] = ['guest', 'stranger', 'revokedOrganiser', 'owner', 'organiser', 'official', 'compOfficial',
  'entrant', 'squadMember', 'matchPlayer', 'opponent', 'friendlyCreator', 'friendlyPlayer'];

export type Lifecycle = 'DRAFT' | 'REGISTRATION_OPEN' | 'REGISTRATION_LOCKED' | 'PUBLISHED' | 'LIVE' | 'COMPLETED' | 'ARCHIVED' | 'CANCELLED';
export interface RacquetCompetition { key: string; visibility: 'PUBLIC' | 'PRIVATE'; lifecycle: Lifecycle; id: string; ssm: string; fixture: string }

const LIFECYCLES: readonly Lifecycle[] = ['DRAFT', 'REGISTRATION_OPEN', 'REGISTRATION_LOCKED', 'PUBLISHED', 'LIVE', 'COMPLETED', 'ARCHIVED', 'CANCELLED'];

/** PUBLIC competitions in every lifecycle, and PRIVATE ones in a few. */
export const RACQUET_COMPETITIONS: readonly RacquetCompetition[] = [
  ...LIFECYCLES.map(lifecycle => ({ visibility: 'PUBLIC' as const, lifecycle })),
  ...(['REGISTRATION_OPEN', 'PUBLISHED', 'LIVE', 'COMPLETED'] as const).map(lifecycle => ({ visibility: 'PRIVATE' as const, lifecycle })),
].map((competition, index) => ({
  ...competition,
  key: `${competition.visibility}/${competition.lifecycle}`,
  id: rid(100 + index), ssm: rid(200 + index), fixture: rid(300 + index),
}));

export const RACQUET_MATCHES = {
  /** Badminton friendly (no competition), LIVE. */
  friendly: rid(400),
  /** Badminton friendly already COMPLETED. */
  finishedFriendly: rid(401),
  /** Tennis friendly of friendlyCreator (a racquet sport that cannot go live yet). */
  tennisFriendly: rid(402),
  /** Badminton friendly of friendlyCreator with status SCHEDULED. */
  scheduledFriendly: rid(403),
} as const;

export const competitionByKey = (key: string) => {
  const found = RACQUET_COMPETITIONS.find(competition => competition.key === key);
  if (!found) throw new Error(`No competition ${key}`);
  return found;
};

const sql = (value: string) => `'${value}'`;

/** Accounts, profiles and all sport rows. Run after every migration up to (at least) the racquet one. */
export async function seedRacquetData(db: PGlite): Promise<void> {
  const accounts = Object.entries(RACQUET_ACCOUNTS);
  const A = RACQUET_ACCOUNTS;
  const statements: string[] = [
    `insert into auth.users(id) values ${accounts.map(([, account]) => `(${sql(account)})`).join(', ')}`,
    `insert into public.profiles(id, display_name) values ${accounts.map(([name, account]) => `(${sql(account)}, ${sql(`Racquet ${name}`)})`).join(', ')}`,
    'set session_replication_role = replica',
    `insert into public.sport_profiles(id, account_id, sport_id, display_name, status)
       select gen_random_uuid(), a.account, s.id, a.name, 'ACTIVE'
       from (values ${accounts.map(([name, account]) => `(${sql(account)}::uuid, ${sql(`Racquet ${name}`)})`).join(', ')}) a(account, name)
       cross join public.sports s where s.code in ('BADMINTON', 'TENNIS')`,
  ];
  const profile = (account: string, sport = 'BADMINTON') =>
    `(select p.id from public.sport_profiles p join public.sports s on s.id = p.sport_id where p.account_id = ${sql(account)} and s.code = ${sql(sport)})`;
  RACQUET_COMPETITIONS.forEach((competition, index) => {
    const entryA = rid(500 + index * 10);
    const entryB = rid(501 + index * 10);
    const entrantEntry = rid(502 + index * 10);
    const squadEntry = rid(503 + index * 10);
    const otherFixture = rid(600 + index);
    statements.push(
      `insert into public.sport_competitions(id, sport_id, kind, name, visibility, lifecycle, owner_account_id, cancelled_at, cancellation_reason)
         select ${sql(competition.id)}, s.id, 'TOURNAMENT', ${sql(`Cup ${competition.key}`)}, ${sql(competition.visibility)}, ${sql(competition.lifecycle)}, ${sql(A.owner)},
           ${competition.lifecycle === 'CANCELLED' ? "now(), 'Rained off'" : 'null, null'}
         from public.sports s where s.code = 'BADMINTON'`,
      `insert into public.sport_competition_access(competition_id, account_id, role, status, granted_by, accepted_at) values
         (${sql(competition.id)}, ${sql(A.organiser)}, 'ORGANIZER', 'ACTIVE', ${sql(A.owner)}, now()),
         (${sql(competition.id)}, ${sql(A.revokedOrganiser)}, 'ORGANIZER', 'REVOKED', ${sql(A.owner)}, now())`,
      `insert into public.sport_competition_entries(id, competition_id, entry_kind) values
         (${sql(entryA)}, ${sql(competition.id)}, 'PLAYER'), (${sql(entryB)}, ${sql(competition.id)}, 'PLAYER'),
         (${sql(entrantEntry)}, ${sql(competition.id)}, 'PLAYER'), (${sql(squadEntry)}, ${sql(competition.id)}, 'SQUAD')`,
      `insert into public.sport_league_players(entry_id, competition_id, division_key, sport_profile_id, display_name_snapshot)
         values (${sql(entrantEntry)}, ${sql(competition.id)}, 'OPEN', ${profile(A.entrant)}, 'Entrant')`,
      `insert into public.sport_tournament_squads(entry_id, competition_id, division_key, source_team_id, name_snapshot)
         values (${sql(squadEntry)}, ${sql(competition.id)}, 'OPEN', gen_random_uuid(), 'Squad')`,
      `insert into public.sport_squad_members(squad_entry_id, sport_profile_id, display_name_snapshot)
         values (${sql(squadEntry)}, ${profile(A.squadMember)}, 'Squad Member')`,
      `insert into public.sport_fixtures(id, competition_id, entrant_a_id, entrant_b_id, display_order, idempotency_key, created_by) values
         (${sql(competition.fixture)}, ${sql(competition.id)}, ${sql(entryA)}, ${sql(entryB)}, 0, ${sql(`fixture-${index}-a`)}, ${sql(A.owner)}),
         (${sql(otherFixture)}, ${sql(competition.id)}, ${sql(entrantEntry)}, ${sql(entryB)}, 1, ${sql(`fixture-${index}-b`)}, ${sql(A.owner)})`,
      `insert into public.sport_fixture_officials(fixture_id, competition_id, account_id, display_name_snapshot, role, assigned_by) values
         (${sql(competition.fixture)}, ${sql(competition.id)}, ${sql(A.official)}, 'Official', 'REFEREE', ${sql(A.owner)}),
         (${sql(otherFixture)}, ${sql(competition.id)}, ${sql(A.compOfficial)}, 'Other Official', 'REFEREE', ${sql(A.owner)})`,
      `insert into public.sport_scoring_matches(id, sport_id, competition_id, fixture_id, match_format, side_a_players, side_b_players, status, created_by)
         select ${sql(competition.ssm)}, s.id, ${sql(competition.id)}, ${sql(competition.fixture)}, 'SINGLES', '["a"]', '["b"]', 'LIVE', ${sql(A.owner)}
         from public.sports s where s.code = 'BADMINTON'`,
      `insert into public.sport_scoring_match_players(scoring_match_id, side, player_order, sport_profile_id, account_id, display_name_snapshot) values
         (${sql(competition.ssm)}, 0, 0, ${profile(A.matchPlayer)}, ${sql(A.matchPlayer)}, 'Match Player'),
         (${sql(competition.ssm)}, 1, 0, ${profile(A.opponent)}, ${sql(A.opponent)}, 'Opponent')`,
    );
  });
  const friendly = (id: string, sport: string, status: string) =>
    `insert into public.sport_scoring_matches(id, sport_id, match_format, side_a_players, side_b_players, status, created_by)
       select ${sql(id)}, s.id, 'SINGLES', '["a"]', '["b"]', ${sql(status)}, ${sql(A.friendlyCreator)} from public.sports s where s.code = ${sql(sport)}`;
  statements.push(
    friendly(RACQUET_MATCHES.friendly, 'BADMINTON', 'LIVE'),
    friendly(RACQUET_MATCHES.finishedFriendly, 'BADMINTON', 'COMPLETED'),
    friendly(RACQUET_MATCHES.tennisFriendly, 'TENNIS', 'LIVE'),
    friendly(RACQUET_MATCHES.scheduledFriendly, 'BADMINTON', 'SCHEDULED'),
    `insert into public.sport_scoring_match_players(scoring_match_id, side, player_order, sport_profile_id, account_id, display_name_snapshot)
       select m.id, m.side, 0, ${'p.id'}, p.account_id, p.display_name
       from (values (${sql(RACQUET_MATCHES.friendly)}::uuid, 0, ${sql(A.friendlyCreator)}::uuid), (${sql(RACQUET_MATCHES.friendly)}::uuid, 1, ${sql(A.friendlyPlayer)}::uuid))
         m(id, side, account)
       join public.sport_profiles p on p.account_id = m.account
       join public.sports s on s.id = p.sport_id and s.code = 'BADMINTON'`,
    'set session_replication_role = origin',
  );
  await db.exec(statements.join(';\n') + ';');
}

/**
 * The audience the requirements give a racquet-sport stream
 * (docs/streaming/badminton-streaming-requirements.md R1), written from the
 * roles above rather than from the SQL, so the matrix test checks the
 * migration against the rule, not against itself.
 */
export function expectedRacquetAudience(role: RacquetRole, match: { competition?: RacquetCompetition; friendly?: boolean }, visibility: 'PUBLIC' | 'TOURNAMENT' | 'FOLLOWERS'): boolean {
  if (visibility === 'FOLLOWERS') return false;
  if (match.friendly) return role === 'friendlyCreator' || role === 'friendlyPlayer';
  const competition = match.competition!;
  const insiders: RacquetRole[] = ['owner', 'organiser', 'official', 'compOfficial', 'entrant', 'squadMember', 'matchPlayer', 'opponent'];
  if (insiders.includes(role)) return true;
  if (visibility !== 'PUBLIC' || competition.visibility !== 'PUBLIC') return false;
  // Guests: published, live, completed or archived only.
  if (role === 'guest') return ['PUBLISHED', 'LIVE', 'COMPLETED', 'ARCHIVED'].includes(competition.lifecycle);
  // Signed-in readers: whoever can read the match (the competition is publicly readable from registration).
  return ['REGISTRATION_OPEN', 'REGISTRATION_LOCKED', 'PUBLISHED', 'LIVE', 'COMPLETED', 'ARCHIVED'].includes(competition.lifecycle);
}

/** Who may stream a match (and use credentials / end): managers, the fixture's officials, a friendly's creator. */
export function expectedRacquetStreamer(role: RacquetRole, match: { friendly?: boolean }): boolean {
  if (match.friendly) return role === 'friendlyCreator';
  return role === 'owner' || role === 'organiser' || role === 'official';
}
