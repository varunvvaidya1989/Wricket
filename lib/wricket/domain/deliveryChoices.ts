import type { BallEvent } from './scoring';
import type { DismissalKind, ExtraKind } from './types';

/**
 * Scorer-facing delivery choices that map onto the standard ball model.
 * Kept pure so the scoring screen, replay and tests agree on strike and credit.
 */

export const MAX_DECLARED_RUNS = 12;
export const MAX_RUN_OUT_COMPLETED_RUNS = 6;

/**
 * Declared runs: the umpire awards runs without the batters running
 * (common in underarm / box cricket, e.g. the ball hits a declared zone or net).
 * They are a legal delivery credited to the striker and charged to the bowler.
 * Batters do not change ends unless the scorer says they did.
 */
export function declaredRunsEvent(runs: number, rotateStrike = false): BallEvent {
  if (!Number.isInteger(runs) || runs < 1 || runs > MAX_DECLARED_RUNS) {
    throw new RangeError(`Declared runs must be between 1 and ${MAX_DECLARED_RUNS}.`);
  }
  return { runs, extra: null, isWicket: false, rotateStrike };
}

export type RunOutDelivery = 'LEGAL' | NonNullable<ExtraKind>;

export interface RunOutChoice {
  /** Runs fully completed before the wicket was broken (off the bat, or extras for wide/bye/leg bye). */
  completedRuns: number;
  /** What kind of delivery the run out happened on. */
  delivery: RunOutDelivery;
  /** Whether the batters had crossed on the incomplete run when the wicket was broken. */
  crossed: boolean;
  outPlayerId: string;
  fielderId?: string;
  assistantFielderId?: string;
}

/**
 * A run out after completed runs. Ends follow the Laws: each completed run swaps
 * the batters, and if they had crossed on the failed run the survivor keeps the
 * end they reached. The vacated end is filled by the incoming batter.
 */
export function runOutEvent(choice: RunOutChoice): BallEvent {
  const { completedRuns } = choice;
  if (!Number.isInteger(completedRuns) || completedRuns < 0 || completedRuns > MAX_RUN_OUT_COMPLETED_RUNS) {
    throw new RangeError(`Completed runs must be between 0 and ${MAX_RUN_OUT_COMPLETED_RUNS}.`);
  }
  const swappedByCompletedRuns = completedRuns % 2 === 1;
  return {
    runs: completedRuns,
    extra: choice.delivery === 'LEGAL' ? null : choice.delivery,
    isWicket: true,
    dismissalKind: 'RUN_OUT' satisfies DismissalKind,
    outPlayerId: choice.outPlayerId,
    fielderId: choice.fielderId,
    assistantFielderId: choice.assistantFielderId,
    rotateStrike: swappedByCompletedRuns !== choice.crossed,
  };
}

/** Total runs the delivery adds to the team score, including wide / no-ball penalties. */
export function runOutDeliveryTotal(delivery: RunOutDelivery, completedRuns: number): number {
  return completedRuns + (delivery === 'WIDE' || delivery === 'NO_BALL' ? 1 : 0);
}
