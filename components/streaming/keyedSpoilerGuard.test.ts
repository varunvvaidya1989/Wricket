import { describe, expect, it } from 'vitest';

import { BADMINTON_CONFIG } from '@/lib/sports/scoring/configs';
import type { Side } from '@/lib/sports/scoring/types';
import { createSpoilerGuard, nextReleaseAt, releaseDue, type SpoilerGuardState } from '@/lib/streaming/spoilerGuard';
import { buildRacquetScoreSnapshot } from '@/lib/streaming/racquetScoreSnapshot';
import type { RacquetScoreSnapshot } from '@/lib/streaming/contract';

import { pushKeyedSnapshot } from './keyedSpoilerGuard';

const DELAY = 8_000;

function score(winners: readonly Side[]): RacquetScoreSnapshot {
  return buildRacquetScoreSnapshot({
    detail: 'FULL', sport: 'BADMINTON', config: BADMINTON_CONFIG, initialServer: 0, options: {}, sideNames: ['A', 'B'], status: 'LIVE',
    events: winners.map((winner, index) => ({ type: 'POINT' as const, sequence: index + 1, winner })),
  });
}
const shownPoints = (state: SpoilerGuardState<RacquetScoreSnapshot>) => state.shown?.sides.map(side => side.currentScore).join('-');

describe('keyed spoiler guard', () => {
  it('skips a snapshot with the same key as the newest one', () => {
    let state = pushKeyedSnapshot(createSpoilerGuard<{ key: string }>(), { key: 'a' }, 0);
    state = pushKeyedSnapshot(state, { key: 'a' }, 100);
    expect(state.pending).toHaveLength(1);
    state = releaseDue(state, DELAY, DELAY);
    expect(pushKeyedSnapshot(state, { key: 'a' }, 9_000)).toBe(state);
    expect(pushKeyedSnapshot(state, undefined, 9_000)).toBe(state);
  });

  it('works for cricket-shaped snapshots unchanged', () => {
    let state = createSpoilerGuard<{ key: string; runs: number }>();
    state = pushKeyedSnapshot(state, { key: '10/1', runs: 10 }, 0);
    state = pushKeyedSnapshot(state, { key: '14/1', runs: 14 }, 30_000);
    expect(releaseDue(state, 8_000, DELAY).shown?.runs).toBe(10);
    expect(releaseDue(state, 38_000, DELAY).shown?.runs).toBe(14);
  });

  it('never shows a rally result early during rapid rally updates, and ends on the latest', () => {
    // A rally every 3 s: 1-0, 2-0, 2-1, 3-1, 4-1, 4-2.
    const rallies: Side[] = [0, 0, 1, 0, 0, 1];
    let state = createSpoilerGuard<RacquetScoreSnapshot>();
    const seen: string[] = [];
    for (let index = 0; index < rallies.length; index += 1) {
      const at = index * 3_000;
      state = pushKeyedSnapshot(state, score(rallies.slice(0, index + 1)), at);
      // Check the overlay every second up to the next rally.
      for (let now = at; now < at + 3_000; now += 1_000) {
        state = releaseDue(state, now, DELAY);
        const value = shownPoints(state);
        if (value && seen.at(-1) !== value) seen.push(value);
        // Whatever is shown was received at least DELAY ago.
        const shownIndex = state.shown ? rallies.findIndex((_, i) => score(rallies.slice(0, i + 1)).key === state.shown?.key) : -1;
        if (shownIndex >= 0) expect(shownIndex * 3_000 + DELAY).toBeLessThanOrEqual(now);
      }
    }
    // After the last rally, keep releasing as each one falls due.
    for (let due = nextReleaseAt(state, DELAY); due !== undefined; due = nextReleaseAt(state, DELAY)) {
      state = releaseDue(state, due, DELAY);
      if (shownPoints(state) !== seen.at(-1)) seen.push(shownPoints(state)!);
    }
    expect(seen).toEqual(['1-0', '2-0', '2-1', '3-1', '4-1', '4-2']);
    expect(state.pending).toHaveLength(0);
  });

  it('delays an undo like any other change', () => {
    let state = createSpoilerGuard<RacquetScoreSnapshot>();
    state = pushKeyedSnapshot(state, score([0]), 0); // 1-0
    state = pushKeyedSnapshot(state, score([0, 0]), 2_000); // 2-0 (mis-tap)
    state = pushKeyedSnapshot(state, score([0]), 3_000); // undo: back to 1-0
    expect(state.pending).toHaveLength(3);
    state = releaseDue(state, 10_000, DELAY);
    expect(shownPoints(state)).toBe('2-0');
    // The undo is not shown before its own delay has passed.
    state = releaseDue(state, 10_999, DELAY);
    expect(shownPoints(state)).toBe('2-0');
    state = releaseDue(state, 11_000, DELAY);
    expect(shownPoints(state)).toBe('1-0');
  });
});
