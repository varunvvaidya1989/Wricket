import type { RacquetScoreSide, RacquetScoreSnapshot, StreamSport } from './contract';
import { activePointEvents, type CloudScoringReplayEvent } from '@/lib/sports/scoring/cloudEvents';
import { SPORT_CONFIGS } from '@/lib/sports/scoring/configs';
import { getCurrentUnit, getUnits, replay } from '@/lib/sports/scoring/engine';
import type { MatchOptions, MatchState, PointEvent, Side, SportConfig } from '@/lib/sports/scoring/types';
import { buildScoreboardView } from '@/lib/sports/scoring/viewModel';

/**
 * Builds the score shown over a racquet-sport stream (RacquetScoreBug).
 * Pure: FULL from the replayed point log (signed-in viewers, the streaming
 * phone), HEADLINE from the guest-safe public snapshot.
 */

export type RacquetStatus = RacquetScoreSnapshot['status'];

export interface RacquetFullScoreInput {
  detail: 'FULL';
  sport: StreamSport;
  config: SportConfig;
  /** Active point events (undos already removed), oldest first. */
  events: readonly PointEvent[];
  initialServer: Side;
  options: MatchOptions;
  sideNames: readonly [string, string];
  /** sport_scoring_matches.status. */
  status: string;
}

export interface RacquetHeadlineScoreInput {
  detail: 'HEADLINE';
  sport: StreamSport;
  sideNames: readonly [string, string];
  status: string;
  /** sport_public_live_snapshots.headline_score, e.g. "1-0 · 15-30". */
  headlineScore: string;
}

export function racquetStatus(value: string): RacquetStatus {
  const status = value.trim().toUpperCase();
  return status === 'LIVE' || status === 'COMPLETED' || status === 'ABANDONED' ? status : 'SCHEDULED';
}

/** The lib/sports scoring config for a racquet StreamSport (undefined for cricket). */
export function racquetConfigFor(sport: StreamSport): SportConfig | undefined {
  if (sport === 'CRICKET') return undefined;
  const id = sport.toLowerCase() as keyof typeof SPORT_CONFIGS;
  return SPORT_CONFIGS[id];
}

const MAX_PLAYER_NAME = 14;

/** Short side name for a phone-width bar: long player names become surnames; doubles stay "A / B". */
export function shortSideName(name: string): string {
  const players = name.split('/').map(part => part.trim()).filter(Boolean);
  if (!players.length) return name.trim();
  return players.map(player => {
    if (player.length <= MAX_PLAYER_NAME) return player;
    const surname = player.split(/\s+/).at(-1) ?? player;
    return surname.length <= MAX_PLAYER_NAME ? surname : `${surname.slice(0, MAX_PLAYER_NAME - 1)}…`;
  }).join(' / ');
}

function withKey(snapshot: Omit<RacquetScoreSnapshot, 'key'>): RacquetScoreSnapshot {
  // Every shown value, in a fixed order: any change gives a new key.
  const key = JSON.stringify([
    snapshot.sport, snapshot.detail, snapshot.status,
    snapshot.sides.map(side => [side.name, side.unitsWon, side.currentScore, side.serving]),
    snapshot.rounds, snapshot.currentUnitLabel ?? '', snapshot.context ?? '', snapshot.winnerName ?? '',
  ]);
  return { ...snapshot, key };
}

const HEADLINE = /^\s*(\d+)\s*-\s*(\d+)\s*(?:·\s*(.+?)\s*-\s*(.+?)\s*)?$/;

function headlineSnapshot(input: RacquetHeadlineScoreInput): RacquetScoreSnapshot {
  const match = HEADLINE.exec(input.headlineScore);
  const units: [number, number] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  const points: [string, string] = match?.[3] !== undefined && match[4] !== undefined ? [match[3], match[4]] : match ? ['0', '0'] : ['–', '–'];
  const status = racquetStatus(input.status);
  const sides = ([0, 1] as const).map((side): RacquetScoreSide => ({
    name: shortSideName(input.sideNames[side]), unitsWon: units[side], currentScore: points[side], serving: false,
  })) as unknown as readonly [RacquetScoreSide, RacquetScoreSide];
  return withKey({ kind: 'RACQUET', sport: input.sport, detail: 'HEADLINE', status, sides, rounds: [] });
}

function completedCount(state: MatchState, level: string): number {
  return getUnits(state, level).filter(unit => unit.isComplete).length;
}

/** GAME/SET/MATCH POINT (strongest for either side), golden point, deuce or a badminton interval. */
function contextTag(input: RacquetFullScoreInput, state: MatchState): string | undefined {
  const { config } = input;
  const game = getCurrentUnit(state, 'game');
  const activeGame = game && !game.isComplete ? game : undefined;
  const tieBreak = activeGame?.variant === 'tie_break';
  const settings = { initialServer: input.initialServer, options: input.options };
  const nextSequence = (input.events.at(-1)?.sequence ?? 0) + 1;
  let rank = 0;
  for (const winner of [0, 1] as const) {
    const next = replay(config, [...input.events, { type: 'POINT', sequence: nextSequence, winner }], settings);
    const value = next.isComplete ? 3
      : completedCount(next, 'set') > completedCount(state, 'set') ? 2
        : completedCount(next, 'game') > completedCount(state, 'game') ? 1 : 0;
    rank = Math.max(rank, value);
  }
  const usesTennisPoints = config.id === 'tennis' || config.id === 'padel';
  if (rank === 3) return 'MATCH POINT';
  if (rank === 2) return 'SET POINT';
  if (config.id === 'padel' && state.options.goldenPoint === true && activeGame && !tieBreak && activeGame.score[0] === 3 && activeGame.score[1] === 3) return 'GOLDEN POINT';
  if (rank === 1) return 'GAME POINT';
  if (usesTennisPoints && activeGame && !tieBreak && activeGame.score[0] >= 3 && activeGame.score[0] === activeGame.score[1]) return 'DEUCE';
  if (config.id === 'badminton') {
    // The rally that took the leader to 11 starts the mid-game interval.
    const lastWinner = input.events.at(-1)?.winner;
    if (activeGame && lastWinner !== undefined && activeGame.score[lastWinner] === 11 && activeGame.score[lastWinner === 0 ? 1 : 0] < 11) return 'INTERVAL';
    if (game?.isComplete) return 'INTERVAL';
  }
  return undefined;
}

function fullSnapshot(input: RacquetFullScoreInput): RacquetScoreSnapshot {
  const { config } = input;
  const state = replay(config, input.events, { initialServer: input.initialServer, options: input.options });
  const view = buildScoreboardView(config, state, input.sideNames);
  const scoredStatus = racquetStatus(input.status);
  // A replay that finished is complete even if the status row lags behind.
  const status: RacquetStatus = state.isComplete && scoredStatus !== 'ABANDONED' ? 'COMPLETED' : scoredStatus;
  const finished = status === 'COMPLETED' || status === 'ABANDONED';
  const sides = view.sides.map((side): RacquetScoreSide => ({
    name: shortSideName(side.name), unitsWon: side.unitsWon, currentScore: side.currentScore, serving: !finished && side.isServing,
  })) as unknown as readonly [RacquetScoreSide, RacquetScoreSide];
  const rounds = view.rounds.filter(round => round.isComplete).map(round => [round.score[0], round.score[1]] as const);
  const level = config.root.child?.level === 'set' ? 'SET' : 'GAME';
  const currentUnitLabel = finished ? undefined
    : view.currentUnitLabel === 'TIE-BREAK' ? 'TIE-BREAK' : `${level} ${rounds.length + 1}`;
  return withKey({
    kind: 'RACQUET', sport: input.sport, detail: 'FULL', status, sides, rounds,
    currentUnitLabel,
    context: finished || status === 'SCHEDULED' && !input.events.length ? undefined : contextTag(input, state),
    winnerName: view.winnerName === undefined ? undefined : shortSideName(view.winnerName),
  });
}

export function buildRacquetScoreSnapshot(input: RacquetFullScoreInput | RacquetHeadlineScoreInput): RacquetScoreSnapshot {
  return input.detail === 'FULL' ? fullSnapshot(input) : headlineSnapshot(input);
}

/** The fields of SportCloudMatchFeed the FULL snapshot needs. */
export interface RacquetFeedLike {
  participantA: string;
  participantB: string;
  status: string;
  rulesSnapshot: Record<string, unknown>;
  events: readonly CloudScoringReplayEvent[];
}

/** Rule options and first server stored with a cloud match, as the sport screens read them. */
export function racquetReplaySettings(rulesSnapshot: Record<string, unknown>): { initialServer: Side; options: MatchOptions } {
  const raw = rulesSnapshot.options;
  const options = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, boolean | number | string | undefined> : {};
  return { initialServer: rulesSnapshot.initial_server === 1 ? 1 : 0, options };
}

/** FULL snapshot from a loaded sport cloud feed; undefined for cricket. */
export function racquetScoreFromFeed(feed: RacquetFeedLike, sport: StreamSport): RacquetScoreSnapshot | undefined {
  const config = racquetConfigFor(sport);
  if (!config) return undefined;
  const settings = racquetReplaySettings(feed.rulesSnapshot);
  return buildRacquetScoreSnapshot({
    detail: 'FULL', sport, config, events: activePointEvents(feed.events), ...settings,
    sideNames: [feed.participantA, feed.participantB], status: feed.status,
  });
}

/** Screen-reader text for the score bar. */
export function racquetScoreAccessibilityLabel(score: RacquetScoreSnapshot): string {
  const [a, b] = score.sides;
  const unitWord = score.sport === 'TENNIS' || score.sport === 'PADEL' ? 'sets' : 'games';
  const parts = [`${a.name} ${a.unitsWon} ${unitWord}, ${b.name} ${b.unitsWon} ${unitWord}`];
  if (score.rounds.length) parts.push(`completed: ${score.rounds.map(round => `${round[0]}-${round[1]}`).join(', ')}`);
  if (score.status === 'COMPLETED') parts.push(score.winnerName ? `${score.winnerName} won` : 'match completed');
  else if (score.status === 'ABANDONED') parts.push('match abandoned');
  else {
    parts.push(`${score.currentUnitLabel ? `${score.currentUnitLabel.toLowerCase()}: ` : 'current game: '}${a.currentScore}-${b.currentScore}`);
    const server = score.sides.find(side => side.serving);
    if (server) parts.push(`${server.name} serving`);
    if (score.context) parts.push(score.context.toLowerCase());
  }
  return `Score. ${parts.join('. ')}.`;
}
