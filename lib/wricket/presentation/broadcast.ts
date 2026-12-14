import type { CloudMatchEvent } from '@/lib/supabase/liveMatchApi';
import type { Ball } from '@/lib/wricket/domain/types';

/**
 * Data for the live broadcast graphics (scoreboard, over orbs, crease, manhattan,
 * momentum). Works from either cloud commentary (viewers) or local balls (scorer).
 */

export interface BroadcastBall {
  id: string;
  overNo: number;
  legalBallInOver: number;
  runsBat: number;
  runsExtra: number;
  extraKind: string | null;
  isLegal: boolean;
  isWicket: boolean;
  dismissalKind?: string;
  strikerId: string;
  nonStrikerId: string;
  bowlerId: string;
  outPlayerId?: string;
  rotateStrike?: boolean;
}

export type BallTone = 'dot' | 'run' | 'four' | 'six' | 'wicket' | 'extra';

export const broadcastPalette = {
  dot: '#6f8075', run: '#e8f0e6', four: '#5fd4ff', six: '#f3cf6f', wicket: '#ff6b5e', extra: '#c4a7ff',
  pitchDeep: '#07100b', pitch: '#0f1f15', floodlight: '#d8ffd0', accent: '#a6f477',
} as const;

/** Chronological balls for one innings from newest-first, already undo-filtered commentary. */
export function ballsFromCommentary(events: readonly CloudMatchEvent[], inningsId: string | undefined): BroadcastBall[] {
  if (!inningsId) return [];
  return events
    .filter(event => event.kind === 'BALL_RECORDED' && String(event.payload.innings_id ?? '') === inningsId)
    .sort((a, b) => a.sequence - b.sequence)
    .map(event => {
      const p = event.payload;
      return {
        id: event.id,
        overNo: Number(p.over_no ?? 0),
        legalBallInOver: Number(p.legal_ball_in_over ?? 0),
        runsBat: Number(p.runs_bat ?? 0),
        runsExtra: Number(p.runs_extra ?? 0),
        extraKind: typeof p.extra_kind === 'string' ? p.extra_kind : null,
        isLegal: Boolean(p.is_legal),
        isWicket: Boolean(p.is_wicket),
        dismissalKind: typeof p.dismissal_kind === 'string' ? p.dismissal_kind : undefined,
        strikerId: String(p.striker_id ?? ''),
        nonStrikerId: String(p.non_striker_id ?? ''),
        bowlerId: String(p.bowler_id ?? ''),
        outPlayerId: typeof p.out_player_id === 'string' ? p.out_player_id : undefined,
        rotateStrike: typeof p.rotate_strike === 'boolean' ? p.rotate_strike : undefined,
      };
    });
}

export function ballsFromLocal(balls: readonly Ball[]): BroadcastBall[] {
  return balls.map(ball => ({
    id: ball.id, overNo: ball.overNo, legalBallInOver: ball.legalBallInOver,
    runsBat: ball.runsBat, runsExtra: ball.runsExtra, extraKind: ball.extraKind,
    isLegal: ball.isLegal, isWicket: ball.isWicket, dismissalKind: ball.dismissal?.kind,
    strikerId: ball.strikerId, nonStrikerId: ball.nonStrikerId, bowlerId: ball.bowlerId,
    outPlayerId: ball.dismissal?.outPlayerId, rotateStrike: ball.rotateStrike,
  }));
}

export function ballToken(ball: BroadcastBall): { label: string; tone: BallTone } {
  if (ball.isWicket) return { label: 'W', tone: 'wicket' };
  const extra = ball.extraKind;
  if (extra === 'WIDE') return { label: ball.runsExtra > 1 ? `${ball.runsExtra}wd` : 'wd', tone: 'extra' };
  if (extra === 'NO_BALL') return { label: ball.runsBat ? `${ball.runsBat}nb` : 'nb', tone: ball.runsBat >= 6 ? 'six' : ball.runsBat >= 4 ? 'four' : 'extra' };
  if (extra === 'BYE') return { label: `${ball.runsExtra}b`, tone: 'extra' };
  if (extra === 'LEG_BYE') return { label: `${ball.runsExtra}lb`, tone: 'extra' };
  if (ball.runsBat === 0) return { label: '•', tone: 'dot' };
  if (ball.runsBat === 6) return { label: '6', tone: 'six' };
  if (ball.runsBat === 4) return { label: '4', tone: 'four' };
  return { label: String(ball.runsBat), tone: 'run' };
}

/** The most recent over (completed or in progress) and how many legal balls remain in it. */
export function currentOver(balls: readonly BroadcastBall[], ballsPerOver = 6): { overNo: number; balls: BroadcastBall[]; remainingLegal: number } {
  const last = balls.at(-1);
  if (!last) return { overNo: 0, balls: [], remainingLegal: ballsPerOver };
  const over = balls.filter(ball => ball.overNo === last.overNo);
  const legal = over.filter(ball => ball.isLegal).length;
  return { overNo: last.overNo, balls: over, remainingLegal: Math.max(0, ballsPerOver - legal) };
}

export interface OverSummary { over: number; runs: number; wickets: number; boundaries: number }

/** Runs and wickets per over, in order, for the manhattan chart. */
export function overSummaries(balls: readonly BroadcastBall[]): OverSummary[] {
  const overs = new Map<number, OverSummary>();
  for (const ball of balls) {
    const row = overs.get(ball.overNo) ?? { over: ball.overNo + 1, runs: 0, wickets: 0, boundaries: 0 };
    row.runs += ball.runsBat + ball.runsExtra;
    row.wickets += ball.isWicket ? 1 : 0;
    row.boundaries += ball.runsBat === 4 || ball.runsBat === 6 ? 1 : 0;
    overs.set(ball.overNo, row);
  }
  return [...overs.values()].sort((a, b) => a.over - b.over);
}

/**
 * Momentum compares the scoring rate over the last `window` legal balls with the
 * innings rate, nudged down by recent wickets. Score is clamped to -1..1.
 */
export function momentum(balls: readonly BroadcastBall[], window = 12): { score: number; recentRate: number; inningsRate: number; label: string } {
  const legalTotal = balls.filter(ball => ball.isLegal).length;
  const runsTotal = balls.reduce((sum, ball) => sum + ball.runsBat + ball.runsExtra, 0);
  const inningsRate = legalTotal ? runsTotal * 6 / legalTotal : 0;
  let legal = 0; let runs = 0; let wickets = 0;
  for (let index = balls.length - 1; index >= 0 && legal < window; index -= 1) {
    const ball = balls[index];
    runs += ball.runsBat + ball.runsExtra;
    wickets += ball.isWicket ? 1 : 0;
    legal += ball.isLegal ? 1 : 0;
  }
  const recentRate = legal ? runs * 6 / legal : 0;
  if (!legal) return { score: 0, recentRate: 0, inningsRate, label: 'Even' };
  const baseline = Math.max(inningsRate, 4);
  const raw = (recentRate - baseline) / baseline - wickets * 0.25;
  const score = Math.max(-1, Math.min(1, raw));
  const label = score > 0.35 ? 'Batting surge' : score > 0.1 ? 'Batting edge' : score < -0.35 ? 'Bowling grip' : score < -0.1 ? 'Bowling edge' : 'Even';
  return { score, recentRate, inningsRate, label };
}

export interface BatterLine { id: string; name: string; runs: number; balls: number; fours: number; sixes: number; onStrike: boolean }
export interface BowlerLine { id: string; name: string; balls: number; runs: number; wickets: number; dots: number }

const bowlerWicket = (kind?: string) => kind !== 'RUN_OUT' && kind !== 'RETIRED_OUT';
const physicalRuns = (ball: BroadcastBall) => ball.extraKind === 'WIDE' ? Math.max(0, ball.runsExtra - 1)
  : ball.extraKind === 'BYE' || ball.extraKind === 'LEG_BYE' ? ball.runsExtra : ball.runsBat;

/** Who is at the crease after the latest ball, with their figures, and the current bowler. */
export function creaseState(balls: readonly BroadcastBall[], names: (id: string) => string, ballsPerOver = 6): {
  striker?: BatterLine; nonStriker?: BatterLine; bowler?: BowlerLine; partnership: { runs: number; balls: number };
} {
  const last = balls.at(-1);
  if (!last) return { partnership: { runs: 0, balls: 0 } };
  const batters = new Map<string, Omit<BatterLine, 'name' | 'onStrike'>>();
  const line = (id: string) => batters.get(id) ?? { id, runs: 0, balls: 0, fours: 0, sixes: 0 };
  for (const ball of balls) {
    const row = line(ball.strikerId);
    row.runs += ball.runsBat;
    row.balls += ball.extraKind === 'WIDE' ? 0 : 1;
    row.fours += ball.runsBat === 4 ? 1 : 0;
    row.sixes += ball.runsBat === 6 ? 1 : 0;
    batters.set(ball.strikerId, row);
  }
  let striker: string | undefined = last.strikerId;
  let nonStriker: string | undefined = last.nonStrikerId;
  if (last.rotateStrike ?? physicalRuns(last) % 2 === 1) [striker, nonStriker] = [nonStriker, striker];
  if (last.isLegal && last.legalBallInOver === ballsPerOver) [striker, nonStriker] = [nonStriker, striker];
  if (last.isWicket && last.outPlayerId) {
    if (striker === last.outPlayerId) striker = undefined;
    if (nonStriker === last.outPlayerId) nonStriker = undefined;
  }
  const batter = (id: string | undefined, onStrike: boolean): BatterLine | undefined => id ? { ...line(id), name: names(id), onStrike } : undefined;

  const bowlerBalls = balls.filter(ball => ball.bowlerId === last.bowlerId);
  const bowler: BowlerLine = {
    id: last.bowlerId, name: names(last.bowlerId),
    balls: bowlerBalls.filter(ball => ball.isLegal).length,
    runs: bowlerBalls.reduce((sum, ball) => sum + ball.runsBat + (ball.extraKind === 'BYE' || ball.extraKind === 'LEG_BYE' ? 0 : ball.runsExtra), 0),
    wickets: bowlerBalls.filter(ball => ball.isWicket && bowlerWicket(ball.dismissalKind)).length,
    dots: bowlerBalls.filter(ball => ball.isLegal && ball.runsBat + ball.runsExtra === 0).length,
  };

  let runs = 0; let legal = 0;
  for (let index = balls.length - 1; index >= 0; index -= 1) {
    if (balls[index].isWicket) break;
    runs += balls[index].runsBat + balls[index].runsExtra;
    legal += balls[index].isLegal ? 1 : 0;
  }
  return { striker: batter(striker, true), nonStriker: batter(nonStriker, false), bowler, partnership: { runs, balls: legal } };
}

/** Ring progress: share of the target reached in a chase, otherwise share of overs bowled. */
export function inningsProgress(runs: number, legalBalls: number, oversLimit: number, target?: number): { fraction: number; value: string; caption: string } {
  if (target && target > 0) {
    const fraction = Math.max(0, Math.min(1, runs / target));
    return { fraction, value: `${Math.round(fraction * 100)}%`, caption: 'OF TARGET' };
  }
  const total = oversLimit * 6;
  const fraction = total > 0 ? Math.max(0, Math.min(1, legalBalls / total)) : 0;
  return { fraction, value: `${Math.round(fraction * 100)}%`, caption: 'OVERS DONE' };
}

export function strikeRate(runs: number, balls: number): string {
  return balls ? (runs * 100 / balls).toFixed(0) : '—';
}

export function oversText(legalBalls: number, ballsPerOver = 6): string {
  return `${Math.floor(legalBalls / ballsPerOver)}.${legalBalls % ballsPerOver}`;
}
