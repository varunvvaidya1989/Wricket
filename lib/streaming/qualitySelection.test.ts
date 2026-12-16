import { describe, expect, it } from 'vitest';

import { QUALITY_PROFILES, type QualityProfileId } from './contract';
import {
  PROFILE_ORDER,
  QUALITY_RULES,
  allowedProfile,
  YOUTUBE_ENCODER,
  connectionHealth,
  createQualityMonitor,
  encoderProfile,
  encoderSettingsFor,
  lowerProfile,
  observeBitrate,
  observeDrop,
  observeConnected,
  observeHeat,
  observeNetwork,
  requiredUploadBps,
  selectInitialProfile,
  selectableProfiles,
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

describe('Smooth 60 fps (racquet sports, opt-in, Wi-Fi only)', () => {
  it('is never chosen automatically, whatever the upload', () => {
    expect(PROFILE_ORDER).not.toContain('SMOOTH_60');
    for (const upload of [undefined, 0, 1_000_000, 10_000_000, 1_000_000_000]) {
      expect(selectInitialProfile(upload)).not.toBe('SMOOTH_60');
    }
    expect(selectInitialProfile(1_000_000_000)).toBe('STANDARD');
  });

  it('is offered only for racquet sports on Wi-Fi', () => {
    expect(selectableProfiles('BADMINTON', 'WIFI')).toEqual(['SMOOTH_60', 'STANDARD', 'DATA_SAVER', 'EMERGENCY']);
    expect(selectableProfiles('BADMINTON', 'CELLULAR')).toEqual(['STANDARD', 'DATA_SAVER', 'EMERGENCY']);
    expect(selectableProfiles('BADMINTON', 'UNKNOWN')).toEqual(['STANDARD', 'DATA_SAVER', 'EMERGENCY']);
  });

  it('leaves cricket profiles unchanged on any network', () => {
    for (const network of ['WIFI', 'CELLULAR', 'UNKNOWN'] as const) {
      expect(selectableProfiles('CRICKET', network)).toEqual(['STANDARD', 'DATA_SAVER', 'EMERGENCY']);
      expect(allowedProfile('CRICKET', network, 'SMOOTH_60')).toBe('STANDARD');
    }
  });

  it('falls back to Standard when the choice is no longer allowed', () => {
    expect(allowedProfile('BADMINTON', 'WIFI', 'SMOOTH_60')).toBe('SMOOTH_60');
    expect(allowedProfile('BADMINTON', 'CELLULAR', 'SMOOTH_60')).toBe('STANDARD');
    expect(allowedProfile('BADMINTON', 'UNKNOWN', 'SMOOTH_60')).toBe('STANDARD');
    expect(allowedProfile('BADMINTON', 'CELLULAR', 'DATA_SAVER')).toBe('DATA_SAVER');
  });

  it('steps down to Standard, never to anything above it', () => {
    expect(lowerProfile('SMOOTH_60')).toBe('STANDARD');
    expect(lowerProfile('STANDARD')).toBe('DATA_SAVER');
  });

  it('steps down to Standard after repeated drops', () => {
    const decision = observeDrop(observeDrop(createQualityMonitor('SMOOTH_60'), 0).state, 1_000);
    expect(decision.stepDownTo).toBe('STANDARD');
  });

  it('steps down to Standard on sustained low bitrate', () => {
    const min = QUALITY_PROFILES.SMOOTH_60.minVideoBitrate;
    const first = observeBitrate(createQualityMonitor('SMOOTH_60'), min - 1, 0);
    const decision = observeBitrate(first.state, min - 1, QUALITY_RULES.lowBitrateMs);
    expect(decision.stepDownTo).toBe('STANDARD');
  });

  it('steps down to Standard once the phone is warm (other profiles wait for hot)', () => {
    expect(observeHeat(createQualityMonitor('SMOOTH_60'), 'NORMAL', 0).stepDownTo).toBeUndefined();
    expect(observeHeat(createQualityMonitor('SMOOTH_60'), 'WARM', 0).stepDownTo).toBe('STANDARD');
    expect(observeHeat(createQualityMonitor('SMOOTH_60'), 'HOT', 0).stepDownTo).toBe('STANDARD');
    expect(observeHeat(createQualityMonitor('STANDARD'), 'WARM', 0).stepDownTo).toBeUndefined();
  });

  it('steps down to Standard when the phone moves to mobile data', () => {
    const decision = observeNetwork(createQualityMonitor('SMOOTH_60'), 'CELLULAR', 0);
    expect(decision.stepDownTo).toBe('STANDARD');
    expect(decision.state).toEqual({ profileId: 'STANDARD', drops: [], lastStepDownAt: 0, switching: true });
    // Even straight after another step-down: mobile data cannot carry 60 fps.
    const cooling = { ...createQualityMonitor('SMOOTH_60'), lastStepDownAt: 0 };
    expect(observeNetwork(cooling, 'CELLULAR', 1).stepDownTo).toBe('STANDARD');
  });

  it('ignores network changes for other profiles and for Wi-Fi', () => {
    for (const id of ['STANDARD', 'DATA_SAVER', 'EMERGENCY'] as QualityProfileId[]) {
      const state = createQualityMonitor(id);
      expect(observeNetwork(state, 'CELLULAR', 0).state).toBe(state);
    }
    const smooth = createQualityMonitor('SMOOTH_60');
    expect(observeNetwork(smooth, 'WIFI', 0).state).toBe(smooth);
    expect(observeNetwork(smooth, 'UNKNOWN', 0).state).toBe(smooth);
  });

  it('never steps back up to Smooth 60 fps', () => {
    let state = observeNetwork(createQualityMonitor('SMOOTH_60'), 'CELLULAR', 0).state;
    state = observeConnected(state);
    for (let at = 1_000; at < 600_000; at += 1_000) {
      const decision = observeBitrate(state, 50_000_000, at);
      expect(decision.stepDownTo).toBeUndefined();
      state = observeNetwork(decision.state, 'WIFI', at).state;
    }
    expect(state.profileId).toBe('STANDARD');
  });
});

describe('SMOOTH_60 on iOS (lead integration)', () => {
  it('is never offered on iOS until the device test passes', () => {
    expect(selectableProfiles('BADMINTON', 'WIFI', 'ios')).not.toContain('SMOOTH_60');
    expect(selectableProfiles('BADMINTON', 'WIFI', 'android')).toContain('SMOOTH_60');
    expect(allowedProfile('BADMINTON', 'WIFI', 'SMOOTH_60', 'ios')).toBe('STANDARD');
  });
});

describe('encoder settings per provider', () => {
  const ids = Object.keys(QUALITY_PROFILES) as QualityProfileId[];

  it('leaves every profile unchanged for Cloudflare (4 s keyframes)', () => {
    for (const id of ids) {
      expect(encoderSettingsFor(QUALITY_PROFILES[id], 'CLOUDFLARE')).toEqual(QUALITY_PROFILES[id]);
      expect(encoderSettingsFor(QUALITY_PROFILES[id], undefined)).toEqual(QUALITY_PROFILES[id]);
      expect(QUALITY_PROFILES[id].keyframeIntervalSeconds).toBe(4);
    }
  });

  it('uses 2 s keyframes on every YouTube profile', () => {
    for (const id of ids) expect(encoderProfile(id, 'YOUTUBE').keyframeIntervalSeconds).toBe(2);
  });

  it('raises 720p profiles to the YouTube 3 Mbps minimum', () => {
    const standard = encoderProfile('STANDARD', 'YOUTUBE');
    expect(standard.videoBitrate).toBe(YOUTUBE_ENCODER.targetVideoBitrate720p);
    expect(standard.minVideoBitrate).toBe(3_000_000);
    expect(standard.maxVideoBitrate).toBeGreaterThanOrEqual(standard.videoBitrate);
    expect(standard.width).toBe(1280);
    expect(standard.id).toBe('STANDARD');
    const smooth = encoderProfile('SMOOTH_60', 'YOUTUBE');
    expect(smooth.videoBitrate).toBe(QUALITY_PROFILES.SMOOTH_60.videoBitrate);
    expect(smooth.minVideoBitrate).toBe(3_000_000);
    expect(smooth.fps).toBe(60);
  });

  it('keeps Data saver and Emergency bitrates as degraded fallbacks', () => {
    for (const id of ['DATA_SAVER', 'EMERGENCY'] as const) {
      const { keyframeIntervalSeconds, ...rest } = encoderProfile(id, 'YOUTUBE');
      const { keyframeIntervalSeconds: original, ...base } = QUALITY_PROFILES[id];
      expect(rest).toEqual(base);
      expect(keyframeIntervalSeconds).toBeLessThan(original);
    }
  });

  it('does not mutate the shared contract profiles', () => {
    encoderProfile('STANDARD', 'YOUTUBE');
    expect(QUALITY_PROFILES.STANDARD.videoBitrate).toBe(2_500_000);
    expect(QUALITY_PROFILES.STANDARD.keyframeIntervalSeconds).toBe(4);
  });

  it('needs more upload for Standard on YouTube', () => {
    const cloudflare = requiredUploadBps(QUALITY_PROFILES.STANDARD);
    const youtube = requiredUploadBps(encoderProfile('STANDARD', 'YOUTUBE'));
    expect(youtube).toBeGreaterThan(cloudflare);
    expect(selectInitialProfile(cloudflare)).toBe('STANDARD');
    expect(selectInitialProfile(cloudflare, 'YOUTUBE')).toBe('DATA_SAVER');
    expect(selectInitialProfile(youtube, 'YOUTUBE')).toBe('STANDARD');
  });

  it('judges YouTube health and step-down against the 3 Mbps minimum', () => {
    expect(connectionHealth('STANDARD', 2_800_000)).toBe('GOOD');
    expect(connectionHealth('STANDARD', 2_800_000, false, 'YOUTUBE')).toBe('FAIR');
    let state = createQualityMonitor('STANDARD');
    state = observeBitrate(state, 2_800_000, 0, 'YOUTUBE').state;
    const decision = observeBitrate(state, 2_800_000, QUALITY_RULES.lowBitrateMs, 'YOUTUBE');
    expect(decision.stepDownTo).toBe('DATA_SAVER');
    let cloudflare = createQualityMonitor('STANDARD');
    cloudflare = observeBitrate(cloudflare, 2_800_000, 0).state;
    expect(observeBitrate(cloudflare, 2_800_000, QUALITY_RULES.lowBitrateMs).stepDownTo).toBeUndefined();
  });
});
