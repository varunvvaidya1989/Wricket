import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SPOILER_DELAY_MS, MAX_SPOILER_DELAY_MS, clampSpoilerDelayMs, createSpoilerGuard, nextReleaseAt, pushSnapshot,
  releaseDue, resolveSpoilerDelay, smoothDelayMs, type SpoilerGuardState,
} from './spoilerGuard';

function feed(values: [string, number][]): SpoilerGuardState<string> {
  return values.reduce((state, [value, at]) => pushSnapshot(state, value, at), createSpoilerGuard<string>());
}

describe('spoiler guard', () => {
  it('holds a snapshot until the delay has passed', () => {
    const state = feed([['wicket', 1_000]]);
    expect(releaseDue(state, 8_999, 8_000).shown).toBeUndefined();
    expect(releaseDue(state, 9_000, 8_000).shown).toBe('wicket');
  });

  it('releases in order and never shows an older snapshot after a newer one', () => {
    let state = feed([['a', 0], ['b', 1_000], ['c', 2_000]]);
    state = releaseDue(state, 8_500, 8_000);
    expect(state.shown).toBe('a');
    state = releaseDue(state, 10_000, 8_000);
    expect(state.shown).toBe('c');
    expect(state.pending).toHaveLength(0);
    state = releaseDue(state, 20_000, 8_000);
    expect(state.shown).toBe('c');
  });

  it('keeps order when the clock goes backwards between pushes', () => {
    let state = feed([['a', 5_000], ['b', 4_000]]);
    expect(state.pending.map(item => item.receivedAt)).toEqual([5_000, 5_000]);
    state = releaseDue(state, 13_000, 8_000);
    expect(state.shown).toBe('b');
  });

  it('eventually shows the latest snapshot (flush)', () => {
    let state = feed([['a', 0], ['b', 100], ['latest', 200]]);
    const due = nextReleaseAt(state, 8_000);
    expect(due).toBe(8_000);
    state = releaseDue(state, due!, 8_000);
    expect(state.shown).toBe('a');
    state = releaseDue(state, nextReleaseAt(state, 8_000)!, 8_000);
    state = releaseDue(state, nextReleaseAt(state, 8_000)!, 8_000);
    expect(state.shown).toBe('latest');
    expect(nextReleaseAt(state, 8_000)).toBeUndefined();
  });

  it('ignores a repeated push of the same value', () => {
    const value = { runs: 10 };
    let state = pushSnapshot(createSpoilerGuard<typeof value>(), value, 0);
    state = pushSnapshot(state, value, 50);
    expect(state.pending).toHaveLength(1);
    state = releaseDue(state, 10_000, 0);
    expect(pushSnapshot(state, value, 20_000)).toBe(state);
  });

  it('releases more when the delay shrinks mid-stream and never takes back a shown score when it grows', () => {
    let state = feed([['a', 0], ['b', 3_000], ['c', 6_000]]);
    state = releaseDue(state, 9_000, 8_000);
    expect(state.shown).toBe('a');
    state = releaseDue(state, 9_000, 3_000);
    expect(state.shown).toBe('c');
    state = pushSnapshot(state, 'd', 9_500);
    state = releaseDue(state, 20_000, 30_000);
    expect(state.shown).toBe('c');
    state = releaseDue(state, 39_500, 30_000);
    expect(state.shown).toBe('d');
  });

  it('clamps the delay between 0 and 30 s', () => {
    expect(clampSpoilerDelayMs(-5)).toBe(0);
    expect(clampSpoilerDelayMs(45_000)).toBe(MAX_SPOILER_DELAY_MS);
    expect(clampSpoilerDelayMs(Number.NaN)).toBe(DEFAULT_SPOILER_DELAY_MS);
    const state = feed([['a', 0]]);
    expect(releaseDue(state, 29_999, 120_000).shown).toBeUndefined();
    expect(releaseDue(state, 30_000, 120_000).shown).toBe('a');
    expect(releaseDue(state, 0, -1_000).shown).toBe('a');
    expect(nextReleaseAt(state, 999_999)).toBe(30_000);
  });
});

describe('resolveSpoilerDelay', () => {
  it('prefers the player offset from live', () => {
    expect(resolveSpoilerDelay({ offsetFromLiveSeconds: 6.5, liveTimestampMs: 1_000, now: 100_000 })).toEqual({ delayMs: 6_500, source: 'measured' });
  });

  it('falls back to the program-date-time timestamp', () => {
    expect(resolveSpoilerDelay({ offsetFromLiveSeconds: null, liveTimestampMs: 95_000, now: 100_000 })).toEqual({ delayMs: 5_000, source: 'measured' });
  });

  it('uses the 8 s default when nothing is measured (web) or samples are implausible', () => {
    expect(resolveSpoilerDelay({ now: 1 })).toEqual({ delayMs: DEFAULT_SPOILER_DELAY_MS, source: 'default' });
    expect(resolveSpoilerDelay({ offsetFromLiveSeconds: -3, liveTimestampMs: null, now: 1 }).source).toBe('default');
    expect(resolveSpoilerDelay({ offsetFromLiveSeconds: 9_999, now: 1 }).source).toBe('default');
  });

  it('clamps large but plausible latency to 30 s', () => {
    expect(resolveSpoilerDelay({ offsetFromLiveSeconds: 45, now: 1 })).toEqual({ delayMs: MAX_SPOILER_DELAY_MS, source: 'measured' });
  });

  it('smooths successive measurements', () => {
    expect(smoothDelayMs(undefined, 6_000)).toBe(6_000);
    expect(smoothDelayMs(8_000, 4_000)).toBeCloseTo(6_800);
    expect(smoothDelayMs(29_000, 90_000)).toBe(MAX_SPOILER_DELAY_MS);
  });
});
