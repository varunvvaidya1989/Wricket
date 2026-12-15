import { QUALITY_PROFILES, qualityProfilesFor, type QualityProfile, type QualityProfileId, type StreamSport } from './contract';

/**
 * Publisher quality selection (plan §4). Pure: no React Native, no timers.
 *
 * - Before going live, pick a profile from a measured upload rate.
 * - While live, step DOWN on repeated drops, sustained low bitrate or heat.
 * - Never step up automatically mid-stream: a link that just struggled is
 *   the worst place to probe for more bandwidth. The streamer can choose a
 *   higher profile again before their next stream.
 * - SMOOTH_60 (racquet sports) is opt-in only and Wi-Fi only: nothing here
 *   ever selects it, and any automatic step-down from it goes to STANDARD.
 */

/**
 * Profiles automatic selection may choose, highest quality first. SMOOTH_60
 * is deliberately absent: only the streamer can pick it.
 */
export const PROFILE_ORDER: readonly QualityProfileId[] = ['STANDARD', 'DATA_SAVER', 'EMERGENCY'];

/** Step-down chain while live: SMOOTH_60 drops to STANDARD, then as before. */
const STEP_DOWN_ORDER: readonly QualityProfileId[] = ['SMOOTH_60', ...PROFILE_ORDER];

/** The phone's network as far as the app knows it. Unknown until the publisher reports a change. */
export type NetworkKind = 'WIFI' | 'CELLULAR' | 'UNKNOWN';

/**
 * Profiles the streamer may choose for a sport, highest first. SMOOTH_60 is
 * offered only for the sports that allow it and only while the phone is
 * known (or confirmed by the streamer) to be on Wi-Fi.
 */
export function selectableProfiles(sport: StreamSport, network: NetworkKind, platform?: string): QualityProfileId[] {
  // iOS: the publisher library forces 60 fps without checking the camera
  // format (possible uncatchable crash). Off until an iPhone device test passes.
  return qualityProfilesFor(sport).filter(id => id !== 'SMOOTH_60' || (network === 'WIFI' && platform !== 'ios'));
}

/**
 * The profile to use for a sport and network: the requested one if the
 * streamer may choose it, otherwise STANDARD. Guards against a stale
 * SMOOTH_60 choice after the phone left Wi-Fi, or on a sport without 60 fps.
 */
export function allowedProfile(sport: StreamSport, network: NetworkKind, requested: QualityProfileId, platform?: string): QualityProfileId {
  if (selectableProfiles(sport, network, platform).includes(requested)) return requested;
  return 'STANDARD';
}

export const QUALITY_RULES = {
  /** Upload must exceed the profile's total bitrate by this factor to be chosen. */
  uploadHeadroom: 1.4,
  /** Drops counted inside this sliding window. */
  dropWindowMs: 5 * 60_000,
  /** This many drops inside the window step the profile down. */
  dropsToStepDown: 2,
  /** Measured bitrate below the profile minimum for this long steps down. */
  lowBitrateMs: 20_000,
  /**
   * After a step-down, ignore drops and low bitrate for this long. Switching
   * profile needs a quick reconnect, which must not count as a new drop.
   */
  stepDownCooldownMs: 30_000,
} as const;

export function requiredUploadBps(profile: QualityProfile): number {
  return Math.ceil((profile.videoBitrate + profile.audioBitrate) * QUALITY_RULES.uploadHeadroom);
}

/**
 * Profile for a measured upload rate in bits per second. Without a usable
 * measurement, Data saver is the default: grounds rarely have the steady
 * 3+ Mbps upload Standard needs, and a backlog makes the phone drop video
 * (first device test, 2026-12-14). The streamer can still pick Standard.
 */
export function selectInitialProfile(measuredUploadBps?: number | null): QualityProfileId {
  if (measuredUploadBps === undefined || measuredUploadBps === null || !Number.isFinite(measuredUploadBps) || measuredUploadBps <= 0) {
    return 'DATA_SAVER';
  }
  for (const id of PROFILE_ORDER) {
    if (measuredUploadBps >= requiredUploadBps(QUALITY_PROFILES[id])) return id;
  }
  return 'EMERGENCY';
}

/** The next lower profile, or undefined at the bottom. SMOOTH_60 → STANDARD. */
export function lowerProfile(id: QualityProfileId): QualityProfileId | undefined {
  return STEP_DOWN_ORDER[STEP_DOWN_ORDER.indexOf(id) + 1];
}

export type HeatLevel = 'NORMAL' | 'WARM' | 'HOT';

export interface QualityMonitorState {
  profileId: QualityProfileId;
  /** Timestamps (ms) of connection drops inside the window. */
  drops: number[];
  /** When the bitrate first fell below the profile minimum, if it still is. */
  lowBitrateSince?: number;
  lastStepDownAt?: number;
  /**
   * True from a step-down until the publisher reports it is connected again.
   * The switch stops and restarts the upload; that reconnect (and the zero
   * bitrate during it) is not a network problem and must not count.
   */
  switching?: boolean;
}

export interface QualityDecision {
  state: QualityMonitorState;
  /** Set when the stream should switch to this (lower) profile now. */
  stepDownTo?: QualityProfileId;
}

export function createQualityMonitor(profileId: QualityProfileId): QualityMonitorState {
  return { profileId, drops: [] };
}

function inCooldown(state: QualityMonitorState, at: number): boolean {
  return state.lastStepDownAt !== undefined && at - state.lastStepDownAt < QUALITY_RULES.stepDownCooldownMs;
}

function stepDown(state: QualityMonitorState, at: number): QualityDecision {
  const next = lowerProfile(state.profileId);
  if (!next) return { state };
  return { state: { profileId: next, drops: [], lastStepDownAt: at, switching: true }, stepDownTo: next };
}

/** Record a dropped connection (the publisher lost the ingest). */
export function observeDrop(state: QualityMonitorState, at: number): QualityDecision {
  if (state.switching || inCooldown(state, at)) return { state };
  const drops = [...state.drops.filter(time => at - time < QUALITY_RULES.dropWindowMs), at];
  const next = { ...state, drops };
  return drops.length >= QUALITY_RULES.dropsToStepDown ? stepDown(next, at) : { state: next };
}

/** Record a measured outgoing bitrate in bits per second. */
export function observeBitrate(state: QualityMonitorState, bps: number, at: number): QualityDecision {
  if (!Number.isFinite(bps) || bps < 0 || state.switching || inCooldown(state, at)) return { state };
  const profile = QUALITY_PROFILES[state.profileId];
  if (bps >= profile.minVideoBitrate) {
    return state.lowBitrateSince === undefined ? { state } : { state: { ...state, lowBitrateSince: undefined } };
  }
  const lowBitrateSince = state.lowBitrateSince ?? at;
  const next = { ...state, lowBitrateSince };
  return at - lowBitrateSince >= QUALITY_RULES.lowBitrateMs ? stepDown(next, at) : { state: next };
}

/** The publisher is connected again: a pending profile switch has finished. */
export function observeConnected(state: QualityMonitorState): QualityMonitorState {
  return state.switching ? { ...state, switching: false } : state;
}

/**
 * Step down before the OS throttles a hot phone (plan §4 "Heat"). 60 fps
 * heats the phone fastest, so SMOOTH_60 already steps down when WARM.
 */
export function observeHeat(state: QualityMonitorState, level: HeatLevel, at: number): QualityDecision {
  const tooHot = level === 'HOT' || (level === 'WARM' && state.profileId === 'SMOOTH_60');
  if (!tooHot || inCooldown(state, at)) return { state };
  return stepDown(state, at);
}

/**
 * The publisher reported a network change. SMOOTH_60 is Wi-Fi only, so a
 * move to mobile data steps it down to STANDARD at once (no cooldown: the
 * upload has just lost its Wi-Fi headroom). Other profiles are unaffected.
 */
export function observeNetwork(state: QualityMonitorState, network: NetworkKind, at: number): QualityDecision {
  if (network !== 'CELLULAR' || state.profileId !== 'SMOOTH_60') return { state };
  return stepDown(state, at);
}

export type ConnectionHealth = 'GOOD' | 'FAIR' | 'POOR';

/**
 * Green / amber / red for the live screen. Unknown bitrate (no sample yet)
 * reads as FAIR rather than claiming a healthy link.
 */
export function connectionHealth(profileId: QualityProfileId, bps: number | undefined, reconnecting = false): ConnectionHealth {
  if (reconnecting) return 'POOR';
  if (bps === undefined || !Number.isFinite(bps)) return 'FAIR';
  const profile = QUALITY_PROFILES[profileId];
  if (bps >= profile.minVideoBitrate) return 'GOOD';
  if (bps >= profile.minVideoBitrate / 2) return 'FAIR';
  return 'POOR';
}
