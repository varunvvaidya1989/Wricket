import type { MatchState, Side } from '@/lib/sports/scoring';

/** How a match was decided. AWARDED: an organiser decided an abandoned match. */
export type SportResultOutcome = 'SCORED' | 'RETIREMENT' | 'WALKOVER' | 'AWARDED';

export interface SportRecordedResult {
  winnerEntryId?: string;
  outcome: SportResultOutcome;
}

interface TieState {
  status: 'SCHEDULED' | 'IN_PROGRESS' | 'CLINCHED' | 'COMPLETED';
  winnerEntryId?: string;
  outcome?: 'WALKOVER';
}

interface RubberLike { scoringMatchId?: string; scoringStatus?: string; result?: SportRecordedResult }
interface FixtureLike extends RubberLike { status: 'SCHEDULED' | 'CANCELLED'; tie?: TieState; matches: readonly RubberLike[] }

export type FixtureStatusLabel = 'Cancelled' | 'Live' | 'Abandoned' | 'Decided' | 'Completed' | 'In progress' | 'Upcoming';

export function outcomeValue(value: unknown): SportResultOutcome | undefined {
  return value === 'SCORED' || value === 'RETIREMENT' || value === 'WALKOVER' || value === 'AWARDED' ? value : undefined;
}

/** The result of a scoring match: the saved winner first, the replayed score as a fallback. */
export function scoringMatchResult(
  match: { status: string; winnerSide?: Side; outcome?: SportResultOutcome },
  state: Pick<MatchState, 'isComplete' | 'winner'>,
  sideNames: readonly [string, string],
): { winner?: Side; title: string; detail: string } | undefined {
  if (match.status === 'ABANDONED') return { title: 'Match abandoned', detail: 'The match stopped without a winner.' };
  const winner = match.winnerSide ?? (state.isComplete ? state.winner : undefined);
  if (winner === undefined || (match.status !== 'COMPLETED' && !state.isComplete)) return undefined;
  const loser = sideNames[winner === 0 ? 1 : 0];
  const detail = match.outcome === 'RETIREMENT' ? `${loser} retired`
    : match.outcome === 'WALKOVER' ? `Walkover · ${loser} did not play`
      : match.outcome === 'AWARDED' ? 'Awarded by the organiser' : 'Final result';
  return { winner, title: sideNames[winner], detail };
}

/** One line for a fixture or tie match, e.g. "Asha won by walkover". */
export function recordedResultLine(result: SportRecordedResult, nameOf: (entryId: string) => string | undefined): string {
  if (!result.winnerEntryId) return 'Drawn';
  const winner = nameOf(result.winnerEntryId) ?? 'Entrant';
  if (result.outcome === 'WALKOVER') return `${winner} won by walkover`;
  if (result.outcome === 'RETIREMENT') return `${winner} won · opponent retired`;
  if (result.outcome === 'AWARDED') return `${winner} won · awarded by organiser`;
  return `${winner} won`;
}

const isLive = (item: RubberLike) => item.scoringStatus === 'LIVE' || item.scoringStatus === 'IN_PROGRESS';

/** The overall result of a fixture: a league match, or a tie once a side cannot be caught. */
export function fixtureResult(fixture: FixtureLike): SportRecordedResult | undefined {
  if (fixture.result) return fixture.result;
  if (fixture.tie?.status === 'CLINCHED' || fixture.tie?.status === 'COMPLETED') {
    return { winnerEntryId: fixture.tie.winnerEntryId, outcome: fixture.tie.outcome ?? 'SCORED' };
  }
  return undefined;
}

export function fixtureStatusLabel(fixture: FixtureLike): FixtureStatusLabel {
  if (fixture.status === 'CANCELLED') return 'Cancelled';
  if (isLive(fixture) || fixture.matches.some(isLive)) return 'Live';
  if (fixture.tie?.status === 'CLINCHED') return 'Decided';
  if (fixtureResult(fixture) || fixture.scoringStatus === 'COMPLETED') return 'Completed';
  if (fixture.scoringStatus === 'ABANDONED') return 'Abandoned';
  return fixture.tie?.status === 'IN_PROGRESS' ? 'In progress' : 'Upcoming';
}

/** Fixtures that would be left without a result if the competition ended now. */
export function undecidedFixtures<T extends FixtureLike>(fixtures: readonly T[]): T[] {
  return fixtures.filter(fixture => fixture.status !== 'CANCELLED' && !fixtureResult(fixture));
}
