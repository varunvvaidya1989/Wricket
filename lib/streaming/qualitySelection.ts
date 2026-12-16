import { QUALITY_PROFILES, qualityProfilesFor, type QualityProfile, type QualityProfileId, type StreamProvider, type StreamSport } from './contract';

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

/**
 * YouTube ingest rules (docs/streaming/youtube-research-platform.md §6):
 * keyframe every 2 s (never more than 4 s), CBR, and at least 3 Mbps video
 * for 720p (30 and 60 fps). Cloudflare keeps the contract's 4 s keyframes and
 * bitrates unchanged.
 */
export const YOUTUBE_ENCODER = {
  keyframeIntervalSeconds: 2,
  /** YouTube's minimum video bitrate for 720p (30 and 60 fps). */
  minVideoBitrate720p: 3_000_000,
  /** Target for 720p: some headroom above the minimum, within a 4G uplink (3 to 4.5 Mbps). */
  targetVideoBitrate720p: 3_500_000,
  maxVideoBitrate720p: 4_500_000,
} as const;

/**
 * The encoder settings to use for a profile on a provider. Pure.
 *
 * - CLOUDFLARE (or unknown): the profile exactly as in the contract.
 * - YOUTUBE: 2 s keyframes on every profile; 720p profiles are raised to the
 *   YouTube minimum (STANDARD becomes 3.5 Mbps, never below 3 Mbps before it
 *   steps down). DATA_SAVER and EMERGENCY keep their bitrates: they stay the
 *   degraded fallbacks (YouTube may show a stream-health warning, but keeps
 *   the broadcast running).
 *
 * The id is unchanged, so step-down and labels work as before.
 */
export function encoderSettingsFor(profile: QualityProfile, provider: StreamProvider | undefined): QualityProfile {
  if (provider !== 'YOUTUBE') return profile;
  const youtube: QualityProfile = { ...profile, keyframeIntervalSeconds: YOUTUBE_ENCODER.keyframeIntervalSeconds };
  if (profile.height < 720) return youtube;
  return {
    ...youtube,
    videoBitrate: Math.max(profile.videoBitrate, YOUTUBE_ENCODER.targetVideoBitrate720p),
    minVideoBitrate: Math.max(profile.minVideoBitrate, YOUTUBE_ENCODER.minVideoBitrate720p),
    maxVideoBitrate: Math.max(profile.maxVideoBitrate, YOUTUBE_ENCODER.maxVideoBitrate720p),
  };
}

/** encoderSettingsFor by profile id. */
export function encoderProfile(id: QualityProfileId, provider: StreamProvider | undefined): QualityProfile {
  return encoderSettingsFor(QUALITY_PROFILES[id], provider);
}

export function requiredUploadBps(profile: QualityProfile): number {
  return Math.ceil((profile.videoBitrate + profile.audioBitrate) * QUALITY_RULES.uploadHeadroom);
}

/**
 * Profile for a measured upload rate in bits per second. Without a usable
 * measurement, Data saver is the default: grounds rarely have the steady
 * 3+ Mbps upload Standard needs, and a backlog makes the phone drop video
 * (first device test, 2026-12-14). The streamer can still pick Standard.
 */
export function selectInitialProfile(measuredUploadBps?: number | null, provider?: StreamProvider): QualityProfileId {
  if (measuredUploadBps === undefined || measuredUploadBps === null || !Number.isFinite(measuredUploadBps) || measuredUploadBps <= 0) {
    return 'DATA_SAVER';
  }
  for (const id of PROFILE_ORDER) {
    if (measuredUploadBps >= requiredUploadBps(encoderProfile(id, provider))) return id;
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

/**
 * Record a measured outgoing bitrate in bits per second. On YouTube the
 * 720p minimum is YouTube's 3 Mbps (encoderSettingsFor).
 */
export function observeBitrate(state: QualityMonitorState, bps: number, at: number, provider?: StreamProvider): QualityDecision {
  if (!Number.isFinite(bps) || bps < 0 || state.switching || inCooldown(state, at)) return { state };
  const profile = encoderProfile(state.profileId, provider);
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
export function connectionHealth(profileId: QualityProfileId, bps: number | undefined, reconnecting = false, provider?: StreamProvider): ConnectionHealth {
  if (reconnecting) return 'POOR';
  if (bps === undefined || !Number.isFinite(bps)) return 'FAIR';
  const profile = encoderProfile(profileId, provider);
  if (bps >= profile.minVideoBitrate) return 'GOOD';
  if (bps >= profile.minVideoBitrate / 2) return 'FAIR';
  return 'POOR';
}
