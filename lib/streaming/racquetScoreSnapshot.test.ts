import { describe, expect, it } from 'vitest';

import { BADMINTON_CONFIG, TENNIS_CONFIG } from '@/lib/sports/scoring/configs';
import type { PointEvent, Side } from '@/lib/sports/scoring/types';

import {
  buildRacquetScoreSnapshot, racquetConfigFor, racquetScoreAccessibilityLabel, racquetScoreFromFeed, shortSideName,
  type RacquetFullScoreInput,
} from './racquetScoreSnapshot';

/** Point events from a list of winners (0 = side A, 1 = side B). */
function points(winners: readonly Side[]): PointEvent[] {
  return winners.map((winner, index) => ({ type: 'POINT', sequence: index + 1, winner }));
}
const repeat = (side: Side, count: number): Side[] => Array.from({ length: count }, () => side);
/** Alternating points from a tie, so the game reaches a.b without anyone winning it. */
function rally(a: number, b: number): Side[] {
  const result: Side[] = [];
  for (let i = 0; i < Math.max(a, b); i += 1) {
    if (i < a) result.push(0);
    if (i < b) result.push(1);
  }
  return result;
}

function badminton(winners: readonly Side[], extra: Partial<RacquetFullScoreInput> = {}) {
  return buildRacquetScoreSnapshot({
    detail: 'FULL', sport: 'BADMINTON', config: BADMINTON_CONFIG, events: points(winners), initialServer: 0, options: {},
    sideNames: ['Lakshya Sen', 'Kidambi Srikanth'], status: 'LIVE', ...extra,
  });
}

function tennis(winners: readonly Side[]) {
  return buildRacquetScoreSnapshot({
    detail: 'FULL', sport: 'TENNIS', config: TENNIS_CONFIG, events: points(winners), initialServer: 0, options: {},
    sideNames: ['A', 'B'], status: 'LIVE',
  });
}

describe('buildRacquetScoreSnapshot FULL', () => {
  it('shows names, current points, the server and the game number', () => {
    const score = badminton([0, 0, 1]);
    expect(score).toMatchObject({
      kind: 'RACQUET', sport: 'BADMINTON', detail: 'FULL', status: 'LIVE', rounds: [], currentUnitLabel: 'GAME 1',
      sides: [
        { name: 'Lakshya Sen', unitsWon: 0, currentScore: '2', serving: false },
        { name: 'Srikanth', unitsWon: 0, currentScore: '1', serving: true },
      ],
    });
    expect(score.context).toBeUndefined();
  });

  it('lists completed games and moves to the next game', () => {
    const score = badminton([...repeat(0, 21), 1]);
    expect(score.rounds).toEqual([[21, 0]]);
    expect(score.sides.map(side => side.unitsWon)).toEqual([1, 0]);
    expect(score.sides.map(side => side.currentScore)).toEqual(['0', '1']);
    expect(score.currentUnitLabel).toBe('GAME 2');
  });

  it('tags game point and match point', () => {
    expect(badminton(repeat(0, 20)).context).toBe('GAME POINT');
    expect(badminton([...repeat(0, 21), ...repeat(0, 20)]).context).toBe('MATCH POINT');
    // Side B can also be on game point.
    expect(badminton(repeat(1, 20)).context).toBe('GAME POINT');
  });

  it('handles setting at 20-all and the 29-all decider', () => {
    expect(badminton(rally(20, 20)).context).toBeUndefined();
    expect(badminton([...rally(20, 20), 0]).context).toBe('GAME POINT');
    expect(badminton(rally(29, 29)).context).toBe('GAME POINT');
  });

  it('shows the interval at 11 and between games', () => {
    expect(badminton(repeat(0, 11)).context).toBe('INTERVAL');
    expect(badminton([...repeat(0, 11), 1]).context).toBeUndefined();
    expect(badminton(repeat(0, 21)).context).toBe('INTERVAL');
  });

  it('tags deuce and set point in tennis notation', () => {
    const deuce = tennis(rally(3, 3));
    expect(deuce.sides.map(side => side.currentScore)).toEqual(['40', '40']);
    expect(deuce.context).toBe('DEUCE');
    expect(tennis([...rally(3, 3), 0]).sides.map(side => side.currentScore)).toEqual(['AD', '40']);
    expect(tennis([...rally(3, 3), 0]).context).toBe('GAME POINT');
    // 5-0 in games and 40-0: set point.
    expect(tennis([...repeat(0, 20), ...repeat(0, 3)]).context).toBe('SET POINT');
    expect(tennis([]).currentUnitLabel).toBe('SET 1');
  });

  it('marks a completed match with the winner and no server or tags', () => {
    const score = badminton([...repeat(0, 21), ...repeat(0, 21)], { status: 'LIVE' });
    expect(score.status).toBe('COMPLETED');
    expect(score.winnerName).toBe('Lakshya Sen');
    expect(score.rounds).toEqual([[21, 0], [21, 0]]);
    expect(score.sides.every(side => !side.serving)).toBe(true);
    expect(score.context).toBeUndefined();
    expect(score.currentUnitLabel).toBeUndefined();
    expect(racquetScoreAccessibilityLabel(score)).toContain('Lakshya Sen won');
  });

  it('changes the key whenever a shown value changes, and only then', () => {
    const a = badminton([0, 1]);
    expect(badminton([0, 1]).key).toBe(a.key);
    expect(badminton([0, 1, 0]).key).not.toBe(a.key);
    // Same points, other server (scored in the other order).
    expect(badminton([1, 0]).key).not.toBe(a.key);
    expect(badminton([0, 1], { sideNames: ['X', 'Kidambi Srikanth'] }).key).not.toBe(a.key);
    expect(badminton([0, 1], { status: 'ABANDONED' }).key).not.toBe(a.key);
    // An undo returns to an earlier key: the guard still treats it as new because it differs from the newest.
    expect(badminton(points([0, 1, 0]).slice(0, 2).map(event => event.winner)).key).toBe(a.key);
  });
});

describe('buildRacquetScoreSnapshot HEADLINE', () => {
  const headline = (headlineScore: string, status = 'LIVE') => buildRacquetScoreSnapshot({
    detail: 'HEADLINE', sport: 'BADMINTON', sideNames: ['Sindhu', 'Okuhara'], status, headlineScore,
  });

  it('parses the public headline, with no server or completed games', () => {
    const score = headline('1-0 · 15-12');
    expect(score).toMatchObject({
      detail: 'HEADLINE', status: 'LIVE', rounds: [],
      sides: [
        { name: 'Sindhu', unitsWon: 1, currentScore: '15', serving: false },
        { name: 'Okuhara', unitsWon: 0, currentScore: '12', serving: false },
      ],
    });
    expect(score.context).toBeUndefined();
  });

  it('reads tennis notation and the bare default', () => {
    expect(headline('0-1 · Love-40').sides.map(side => side.currentScore)).toEqual(['Love', '40']);
    expect(headline('0-0').sides.map(side => [side.unitsWon, side.currentScore])).toEqual([[0, '0'], [0, '0']]);
    expect(headline('garbled').sides.map(side => side.currentScore)).toEqual(['–', '–']);
  });

  it('maps status and changes key with the score', () => {
    expect(headline('2-0 · 21-15', 'COMPLETED').status).toBe('COMPLETED');
    expect(headline('0-0', 'whatever').status).toBe('SCHEDULED');
    expect(headline('1-0 · 3-2').key).not.toBe(headline('1-0 · 3-3').key);
    expect(headline('1-0 · 3-2').key).toBe(headline('1-0 · 3-2').key);
  });
});

describe('helpers', () => {
  it('shortens long player names to surnames, keeping doubles pairs', () => {
    expect(shortSideName('Saina Nehwal')).toBe('Saina Nehwal');
    expect(shortSideName('Pusarla Venkata Sindhu')).toBe('Sindhu');
    expect(shortSideName('Satwiksairaj Rankireddy / Chirag Shetty')).toBe('Rankireddy / Chirag Shetty');
  });

  it('builds from a cloud feed, ignoring undone points', () => {
    const event = (sequence: number, winner: Side, id = `e${sequence}`) => ({ sequence, clientEventId: id, kind: 'POINT', payload: { winner }, createdAt: '2026-12-15T10:00:00Z' });
    const score = racquetScoreFromFeed({
      participantA: 'A', participantB: 'B', status: 'LIVE', rulesSnapshot: { initial_server: 1 },
      events: [event(1, 0), event(2, 0), { sequence: 3, clientEventId: 'u', kind: 'UNDO', payload: {}, reversesClientEventId: 'e2', createdAt: '' }],
    }, 'BADMINTON');
    expect(score?.sides.map(side => side.currentScore)).toEqual(['1', '0']);
    expect(racquetScoreFromFeed({ participantA: 'A', participantB: 'B', status: 'LIVE', rulesSnapshot: {}, events: [] }, 'CRICKET')).toBeUndefined();
    expect(racquetConfigFor('TABLE_TENNIS')?.id).toBe('table_tennis');
  });
});
