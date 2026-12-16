import { BURNED_IN_SCORE_NAMES, type RacquetScoreSnapshot } from '@/lib/streaming/contract';
import type { ScoreBugSnapshot } from '@/components/streaming/streamViewModel';

/**
 * What the score drawn into the video shows (phase 2). The video is public
 * and permanent on YouTube, so only team/side names are ever used, never
 * player names (`BURNED_IN_SCORE_NAMES`, product decision 2026-12-15):
 * - cricket: team names, runs/wickets, overs, target. No batters, no bowler.
 * - racquet: team/club names when known, else "Side A" / "Side B". The
 *   snapshot's side names are participant (player) names and are never used.
 */
export const BURN_IN_NAME_POLICY: typeof BURNED_IN_SCORE_NAMES = BURNED_IN_SCORE_NAMES;

export const SIDE_FALLBACK_LABELS = ['Side A', 'Side B'] as const;

const MAX_NAME_LENGTH = 24;

export interface CricketBurnInLabels {
  kind: 'CRICKET';
  /** Changes only when something drawn changes (capture is skipped otherwise). */
  key: string;
  batting: string;
  bowling: string;
  /** e.g. "123/4". */
  score: string;
  /** e.g. "12.3 ov". */
  overs: string;
  /** e.g. "Target 180". */
  target?: string;
}

export interface RacquetBurnInSide {
  label: string;
  /** Games or sets won. */
  units: string;
  /** Points in the current game. */
  points: string;
  serving: boolean;
}

export interface RacquetBurnInLabels {
  kind: 'RACQUET';
  key: string;
  sides: readonly [RacquetBurnInSide, RacquetBurnInSide];
  /** e.g. "GAME 3". */
  unitLabel?: string;
  /** e.g. "MATCH POINT". */
  context?: string;
}

export type BurnInLabels = CricketBurnInLabels | RacquetBurnInLabels;

export type BurnInInput =
  | { kind: 'CRICKET'; snapshot: ScoreBugSnapshot }
  | {
    kind: 'RACQUET';
    snapshot: RacquetScoreSnapshot;
    /** Team or club names per side, when the match has them. Never player names. */
    teamNames?: readonly [string | undefined, string | undefined];
  };

function tidy(name: string): string {
  const flat = name.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_NAME_LENGTH ? `${flat.slice(0, MAX_NAME_LENGTH - 1).trimEnd()}…` : flat;
}

// Collapse every kind of whitespace (double spaces, tabs, NBSP) the same way tidy() does, so a name can't slip past the check and still be drawn.
const lower = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();

/** Individual names in a side name, e.g. "Ann Lee / Bea Kim" → ["ann lee", "bea kim"]. */
function personNames(sideName: string): string[] {
  return sideName.split(/\s*(?:\/|&|\+|,| and )\s*/i).map(lower).filter(part => part.length > 1);
}

/** True when `text` contains any participant name (or part of a pair) from the snapshot. */
function mentionsParticipant(text: string, snapshot: RacquetScoreSnapshot): boolean {
  const haystack = lower(text);
  const names = snapshot.sides.flatMap(side => [lower(side.name), ...personNames(side.name)]).filter(Boolean);
  if (snapshot.winnerName) names.push(lower(snapshot.winnerName), ...personNames(snapshot.winnerName));
  return names.some(name => name.length > 1 && haystack.includes(name));
}

function racquetSideLabel(index: 0 | 1, input: Extract<BurnInInput, { kind: 'RACQUET' }>): string {
  const candidate = input.teamNames?.[index]?.trim();
  // A "team name" that is really a participant name, or looks like a doubles
  // pair ("A / B"), is not used.
  if (!candidate || /\s\/\s|\//.test(candidate) || mentionsParticipant(candidate, input.snapshot)) {
    return SIDE_FALLBACK_LABELS[index];
  }
  return tidy(candidate);
}

/** Labels for the burned-in bar, or undefined when there is nothing to draw yet. */
export function burnInLabels(input: BurnInInput): BurnInLabels | undefined {
  if (input.kind === 'CRICKET') {
    const s = input.snapshot;
    const labels: CricketBurnInLabels = {
      kind: 'CRICKET',
      key: '',
      batting: tidy(s.batting),
      bowling: tidy(s.bowling),
      score: `${s.runs}/${s.wickets}`,
      overs: `${s.overs} ov`,
      target: s.target !== undefined && s.target > 0 ? `Target ${s.target}` : undefined,
    };
    labels.key = ['C', labels.batting, labels.bowling, labels.score, labels.overs, labels.target ?? ''].join('|');
    return labels;
  }
  const s = input.snapshot;
  if (s.status === 'SCHEDULED' || s.status === 'ABANDONED') return undefined;
  const finished = s.status === 'COMPLETED';
  const side = (index: 0 | 1): RacquetBurnInSide => ({
    label: racquetSideLabel(index, input),
    units: String(s.sides[index].unitsWon),
    points: finished ? '' : s.sides[index].currentScore,
    serving: !finished && s.sides[index].serving,
  });
  const safeTag = (text: string | undefined) =>
    text && !finished && !mentionsParticipant(text, s) ? tidy(text) : undefined;
  const labels: RacquetBurnInLabels = {
    kind: 'RACQUET',
    key: '',
    sides: [side(0), side(1)],
    unitLabel: finished ? 'FINAL' : safeTag(s.currentUnitLabel),
    context: safeTag(s.context),
  };
  labels.key = ['R', ...labels.sides.flatMap(x => [x.label, x.units, x.points, x.serving ? '1' : '0']), labels.unitLabel ?? '', labels.context ?? ''].join('|');
  return labels;
}

/** Every string drawn into the video (for tests and audits). */
export function burnInStrings(labels: BurnInLabels): string[] {
  if (labels.kind === 'CRICKET') {
    return [labels.batting, labels.bowling, labels.score, labels.overs, labels.target].filter((x): x is string => Boolean(x));
  }
  return [
    ...labels.sides.flatMap(side => [side.label, side.units, side.points]),
    labels.unitLabel, labels.context,
  ].filter((x): x is string => Boolean(x));
}
