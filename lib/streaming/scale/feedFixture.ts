import type { PGlite } from '@electric-sql/pglite';

import { RestClient, type Persona } from './stage1Db';

/**
 * A scored cricket match for the feed seam tests: real scoring RPCs
 * (acquire_scoring_lease, append_match_event, append_match_lifecycle_event),
 * called exactly as lib/supabase/cloudScoringApi.ts calls them.
 */

export const IDS = {
  owner: '00000000-0000-4000-8000-0000000000a1',
  organiser: '00000000-0000-4000-8000-0000000000a2',
  member: '00000000-0000-4000-8000-0000000000a3',
  stranger: '00000000-0000-4000-8000-0000000000a4',
  tournament: '00000000-0000-4000-8000-0000000000b1',
  teamA: '00000000-0000-4000-8000-0000000000c1',
  teamB: '00000000-0000-4000-8000-0000000000c2',
  publicMatch: '00000000-0000-4000-8000-0000000000d1',
  privateMatch: '00000000-0000-4000-8000-0000000000d2',
  innings1: '00000000-0000-4000-8000-0000000000e1',
  innings2: '00000000-0000-4000-8000-0000000000e2',
} as const;

export const ORGANISER: Persona = { name: 'organiser', account: IDS.organiser, role: 'authenticated' };
export const MEMBER: Persona = { name: 'member', account: IDS.member, role: 'authenticated' };
export const STRANGER: Persona = { name: 'stranger', account: IDS.stranger, role: 'authenticated' };

/** Player ids: A1..A11 bat first, B1..B11 bowl first. */
export const playerId = (team: 'A' | 'B', index: number) =>
  `00000000-0000-4000-8000-0000000${team === 'A' ? '1' : '2'}${String(index).padStart(4, '0')}`;

export async function seedTournamentMatches(db: PGlite): Promise<void> {
  const players = (['A', 'B'] as const).flatMap(team => Array.from({ length: 11 }, (_, i) =>
    `('${playerId(team, i + 1)}', '${team}${i + 1}')`)).join(', ');
  await db.exec(`
    insert into auth.users(id) values ('${IDS.owner}'), ('${IDS.organiser}'), ('${IDS.member}'), ('${IDS.stranger}');
    insert into public.profiles(id, display_name) values ('${IDS.owner}', 'Owner'), ('${IDS.organiser}', 'Organiser'),
      ('${IDS.member}', 'Member'), ('${IDS.stranger}', 'Stranger');
    insert into public.tournaments(id, name, format, start_date, created_by, visibility, guest_viewing)
      values ('${IDS.tournament}', 'Cup', 'T20', '2026-12-01', '${IDS.owner}', 'PUBLIC', true);
    insert into public.tournament_members(tournament_id, account_id, role, status) values
      ('${IDS.tournament}', '${IDS.organiser}', 'ADMIN', 'ACTIVE'),
      ('${IDS.tournament}', '${IDS.member}', 'SCORER', 'ACTIVE');
    insert into public.teams(id, tournament_id, name, short_name, color_hex) values
      ('${IDS.teamA}', '${IDS.tournament}', 'Alpha', 'ALP', '#112233'), ('${IDS.teamB}', '${IDS.tournament}', 'Beta', 'BET', '#445566');
    insert into public.players(id, display_name) values ${players};
  `);
}

/** A fresh IN_PROGRESS match with innings 1 (Alpha batting). */
export async function createMatch(db: PGlite, matchId: string, visibility: 'PUBLIC' | 'PRIVATE', inningsId: string): Promise<void> {
  await db.query(`insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by)
    values ($1, $2, $3, $4, 'T20', $5, 'IN_PROGRESS', $6)`, [matchId, IDS.tournament, IDS.teamA, IDS.teamB, visibility, IDS.organiser]);
  await db.query(`insert into public.match_innings(id, match_id, sequence, batting_team_id, bowling_team_id, status)
    values ($1, $2, 1, $3, $4, 'IN_PROGRESS')`, [inningsId, matchId, IDS.teamA, IDS.teamB]);
}

export interface BallInput {
  runsBat?: number;
  runsExtra?: number;
  extraKind?: string | null;
  legal?: boolean;
  wicket?: boolean;
  striker: string;
  nonStriker: string;
  bowler: string;
  outPlayer?: string;
  fielder?: string;
}

const LIFECYCLE = new Set(['INNINGS_CLOSED', 'INNINGS_STARTED', 'MATCH_COMPLETED', 'MATCH_ABANDONED']);

/** The scorer's phone: one lease, sequence-checked commands, idempotent client event ids. */
export class Scorer {
  readonly client: RestClient;
  private lease = '';
  private sequence = 0;
  private counter = 0;
  inningsId: string;
  readonly ballIds: string[] = [];

  constructor(db: PGlite, readonly matchId: string, inningsId: string, persona: Persona = ORGANISER) {
    this.client = new RestClient(db, persona);
    this.inningsId = inningsId;
  }

  async start(): Promise<void> {
    const { data, error } = await this.client.rpc('acquire_scoring_lease', { p_match_id: this.matchId, p_device_id: 'scorer-phone' });
    if (error) throw new Error(error.message);
    this.lease = (data as { lease_token: string }).lease_token;
  }

  async command(kind: string, payload: Record<string, unknown>, clientEventId = `${this.matchId.slice(-4)}-${kind}-${++this.counter}`): Promise<{ sequence: number; duplicate: boolean }> {
    const { data, error } = await this.client.rpc(LIFECYCLE.has(kind) ? 'append_match_lifecycle_event' : 'append_match_event', {
      p_match_id: this.matchId,
      p_client_event_id: clientEventId,
      p_expected_sequence: this.sequence,
      p_lease_token: this.lease,
      p_kind: kind,
      p_payload: payload,
    });
    if (error) throw new Error(`${kind}: ${error.message}`);
    const result = data as { sequence: number | string; duplicate: boolean };
    if (!result.duplicate) this.sequence = Number(result.sequence);
    return { sequence: Number(result.sequence), duplicate: result.duplicate };
  }

  async ball(input: BallInput): Promise<string> {
    const id = `${this.matchId.slice(-4)}-ball-${++this.counter}`;
    await this.command('BALL_RECORDED', {
      innings_id: this.inningsId,
      over_no: 0,
      ball_in_over: 0,
      legal_ball_in_over: 0,
      striker_id: input.striker,
      non_striker_id: input.nonStriker,
      bowler_id: input.bowler,
      runs_bat: input.runsBat ?? 0,
      runs_extra: input.runsExtra ?? 0,
      extra_kind: input.extraKind ?? null,
      is_legal: input.legal ?? true,
      is_wicket: input.wicket ?? false,
      ...(input.wicket ? { dismissal_kind: 'CAUGHT', out_player_id: input.outPlayer ?? input.striker, fielder_id: input.fielder } : {}),
    }, id);
    this.ballIds.push(id);
    return id;
  }

  /** The app's undo: a BALL_CORRECTED event targeting the ball's client event id. */
  undo(ballClientId: string) {
    return this.command('BALL_CORRECTED', { innings_id: this.inningsId, target_client_event_id: ballClientId, correction: 'UNDO' });
  }

  adjust(runs: number) {
    return this.command('SCORE_ADJUSTED', { innings_id: this.inningsId, runs, adjustment_kind: 'PENALTY' });
  }

  retire(player: string, kind: 'RETIRED_HURT' | 'RETIRED_OUT') {
    return this.command('BATTER_RETIRED', { innings_id: this.inningsId, player_id: player, retirement_kind: kind });
  }

  closeInnings() {
    return this.command('INNINGS_CLOSED', { innings_id: this.inningsId });
  }

  async startInnings(inningsId: string, sequence: number, battingTeamId: string, bowlingTeamId: string, target?: number) {
    const result = await this.command('INNINGS_STARTED', {
      innings_id: inningsId, sequence, batting_team_id: battingTeamId, bowling_team_id: bowlingTeamId, ...(target !== undefined ? { target } : {}),
    });
    this.inningsId = inningsId;
    return result;
  }

  complete(winnerTeamId: string) {
    return this.command('MATCH_COMPLETED', { result: { kind: 'WIN', winnerTeamId } });
  }
}
