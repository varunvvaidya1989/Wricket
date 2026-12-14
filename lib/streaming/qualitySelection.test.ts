import { describe, expect, it } from 'vitest';

import { QUALITY_PROFILES } from './contract';
import {
  QUALITY_RULES,
  connectionHealth,
  createQualityMonitor,
  lowerProfile,
  observeBitrate,
  observeDrop,
  observeConnected,
  observeHeat,
  requiredUploadBps,
  selectInitialProfile,
} from './qualitySelection';

describe('initial profile from a measured upload rate', () => {
  it('defaults to Data saver without a usable measurement', () => {
    for (const value of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(selectInitialProfile(value)).toBe('DATA_SAVER');
    }
  });

  it('requires headroom above the profile bitrate', () => {
    const standard = requiredUploadBps(QUALITY_PROFILES.STANDARD);
    const saver = requiredUploadBps(QUALITY_PROFILES.DATA_SAVER);
    expect(standard).toBe(Math.ceil((2_500_000 + 128_000) * QUALITY_RULES.uploadHeadroom));
    expect(selectInitialProfile(standard)).toBe('STANDARD');
    expect(selectInitialProfile(standard - 1)).toBe('DATA_SAVER');
    expect(selectInitialProfile(saver)).toBe('DATA_SAVER');
    expect(selectInitialProfile(saver - 1)).toBe('EMERGENCY');
    expect(selectInitialProfile(100_000)).toBe('EMERGENCY');
  });

  it('orders profiles from highest to lowest', () => {
    expect(lowerProfile('STANDARD')).toBe('DATA_SAVER');
    expect(lowerProfile('DATA_SAVER')).toBe('EMERGENCY');
    expect(lowerProfile('EMERGENCY')).toBeUndefined();
  });
});

describe('mid-stream step-down', () => {
  it('steps down after repeated drops inside the window', () => {
    const first = observeDrop(createQualityMonitor('STANDARD'), 0);
    expect(first.stepDownTo).toBeUndefined();
    const second = observeDrop(first.state, 60_000);
    expect(second.stepDownTo).toBe('DATA_SAVER');
    expect(second.state).toEqual({ profileId: 'DATA_SAVER', drops: [], lastStepDownAt: 60_000, switching: true });
  });

  it('forgets drops older than the window', () => {
    const first = observeDrop(createQualityMonitor('STANDARD'), 0);
    const later = observeDrop(first.state, QUALITY_RULES.dropWindowMs + 1);
    expect(later.stepDownTo).toBeUndefined();
    expect(later.state.drops).toEqual([QUALITY_RULES.dropWindowMs + 1]);
  });

  it('ignores the reconnect caused by its own switch (cooldown)', () => {
    const switched = observeDrop(observeDrop(createQualityMonitor('STANDARD'), 0).state, 1_000).state;
    const during = observeDrop(observeDrop(switched, 2_000).state, 3_000);
    expect(during.stepDownTo).toBeUndefined();
    expect(during.state.profileId).toBe('DATA_SAVER');
    expect(during.state.drops).toEqual([]);
  });

  it('does not count the stop/restart of its own profile switch as a drop, however long it takes', () => {
    const switched = observeDrop(observeDrop(createQualityMonitor('STANDARD'), 0).state, 1_000);
    expect(switched.stepDownTo).toBe('DATA_SAVER');
    // The switch reconnect is slow: its disconnect events and zero bitrate arrive after the cooldown.
    const late = QUALITY_RULES.stepDownCooldownMs + 10_000;
    let decision = observeDrop(switched.state, late);
    decision = observeDrop(decision.state, late + 1_000);
    decision = observeBitrate(decision.state, 0, late + 2_000);
    decision = observeBitrate(decision.state, 0, late + 2_000 + QUALITY_RULES.lowBitrateMs);
    expect(decision.stepDownTo).toBeUndefined();
    expect(decision.state.profileId).toBe('DATA_SAVER');
    expect(decision.state.drops).toEqual([]);
    expect(decision.state.lowBitrateSince).toBeUndefined();

    // Once connected again on the new profile, real drops count as usual.
    const connected = observeConnected(decision.state);
    expect(connected.switching).toBe(false);
    const again = observeDrop(observeDrop(connected, late + 60_000).state, late + 61_000);
    expect(again.stepDownTo).toBe('EMERGENCY');
  });

  it('observeConnected is a no-op when no switch is pending', () => {
    const state = createQualityMonitor('STANDARD');
    expect(observeConnected(state)).toBe(state);
  });

  it('steps down after sustained low bitrate, not on a brief dip', () => {
    const min = QUALITY_PROFILES.STANDARD.minVideoBitrate;
    let decision = observeBitrate(createQualityMonitor('STANDARD'), min - 1, 0);
    expect(decision.state.lowBitrateSince).toBe(0);
    decision = observeBitrate(decision.state, min + 1, 5_000);
    expect(decision.state.lowBitrateSince).toBeUndefined();

    decision = observeBitrate(decision.state, min - 1, 10_000);
    decision = observeBitrate(decision.state, min - 1, 10_000 + QUALITY_RULES.lowBitrateMs - 1);
    expect(decision.stepDownTo).toBeUndefined();
    decision = observeBitrate(decision.state, min - 1, 10_000 + QUALITY_RULES.lowBitrateMs);
    expect(decision.stepDownTo).toBe('DATA_SAVER');
  });

  it('never steps up automatically, however good the link', () => {
    let state = createQualityMonitor('EMERGENCY');
    for (let at = 0; at < 600_000; at += 1_000) {
      const decision = observeBitrate(state, 50_000_000, at);
      expect(decision.stepDownTo).toBeUndefined();
      state = decision.state;
    }
    expect(state.profileId).toBe('EMERGENCY');
  });

  it('stays on Emergency when there is nothing lower', () => {
    const decision = observeDrop(observeDrop(createQualityMonitor('EMERGENCY'), 0).state, 1_000);
    expect(decision.stepDownTo).toBeUndefined();
    expect(decision.state.profileId).toBe('EMERGENCY');
  });

  it('steps down when the phone runs hot', () => {
    expect(observeHeat(createQualityMonitor('STANDARD'), 'WARM', 0).stepDownTo).toBeUndefined();
    const hot = observeHeat(createQualityMonitor('STANDARD'), 'HOT', 0);
    expect(hot.stepDownTo).toBe('DATA_SAVER');
    expect(observeHeat(hot.state, 'HOT', 1_000).stepDownTo).toBeUndefined();
    expect(observeHeat(hot.state, 'HOT', QUALITY_RULES.stepDownCooldownMs).stepDownTo).toBe('EMERGENCY');
  });

  it('ignores invalid bitrate samples', () => {
    const state = createQualityMonitor('STANDARD');
    expect(observeBitrate(state, Number.NaN, 0).state).toBe(state);
    expect(observeBitrate(state, -5, 0).state).toBe(state);
  });
});

describe('connection health', () => {
  it('maps bitrate against the profile minimum', () => {
    const min = QUALITY_PROFILES.DATA_SAVER.minVideoBitrate;
    expect(connectionHealth('DATA_SAVER', min)).toBe('GOOD');
    expect(connectionHealth('DATA_SAVER', min / 2)).toBe('FAIR');
    expect(connectionHealth('DATA_SAVER', min / 2 - 1)).toBe('POOR');
    expect(connectionHealth('DATA_SAVER', undefined)).toBe('FAIR');
    expect(connectionHealth('DATA_SAVER', 10_000_000, true)).toBe('POOR');
  });
});
