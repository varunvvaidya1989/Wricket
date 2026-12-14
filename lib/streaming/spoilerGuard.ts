/**
 * Spoiler guard for the score overlay on live video (plan §5).
 *
 * Realtime scores reach the phone several seconds before the HLS video shows
 * the same moment. The guard buffers score snapshots and releases each one
 * only after the current video delay, so a wicket never appears on the
 * overlay before viewers see it. Pure: the caller supplies the clock.
 */

/** Used when the player cannot measure latency (web, or no EXT-X-PROGRAM-DATE-TIME). */
export const DEFAULT_SPOILER_DELAY_MS = 8_000;
export const MAX_SPOILER_DELAY_MS = 30_000;

export interface BufferedSnapshot<T> {
  value: T;
  /** Time the snapshot reached the device (ms since epoch). Never decreases inside the buffer. */
  receivedAt: number;
}

export interface SpoilerGuardState<T> {
  /** Snapshots waiting for release, oldest first. */
  pending: BufferedSnapshot<T>[];
  /** The snapshot currently shown on the overlay, if any. */
  shown?: T;
}

export function createSpoilerGuard<T>(): SpoilerGuardState<T> {
  return { pending: [] };
}

/** Clamp a delay to 0..30 s. Non-finite input falls back to the default. */
export function clampSpoilerDelayMs(delayMs: number): number {
  if (!Number.isFinite(delayMs)) return DEFAULT_SPOILER_DELAY_MS;
  return Math.min(MAX_SPOILER_DELAY_MS, Math.max(0, delayMs));
}

/**
 * Buffer a new snapshot. A receivedAt earlier than the newest buffered one
 * (clock adjustment) is raised to it, so releases always stay in order.
 * A value equal by reference to the newest buffered/shown one is ignored.
 */
export function pushSnapshot<T>(state: SpoilerGuardState<T>, value: T, receivedAt: number): SpoilerGuardState<T> {
  const newest = state.pending.at(-1);
  if ((newest ? newest.value : state.shown) === value) return state;
  const at = newest ? Math.max(newest.receivedAt, receivedAt) : receivedAt;
  return { ...state, pending: [...state.pending, { value, receivedAt: at }] };
}

/**
 * Release every snapshot that has waited at least `delayMs` (clamped).
 * The overlay shows the newest released one; older ones are skipped, never
 * shown out of order. A shrinking delay releases more, a growing delay never
 * takes back what is already shown.
 */
export function releaseDue<T>(state: SpoilerGuardState<T>, now: number, delayMs: number): SpoilerGuardState<T> {
  const delay = clampSpoilerDelayMs(delayMs);
  let index = 0;
  while (index < state.pending.length && state.pending[index].receivedAt + delay <= now) index += 1;
  if (index === 0) return state;
  return { pending: state.pending.slice(index), shown: state.pending[index - 1].value };
}

/** When the next buffered snapshot becomes due, for scheduling a timer. */
export function nextReleaseAt<T>(state: SpoilerGuardState<T>, delayMs: number): number | undefined {
  const next = state.pending[0];
  return next ? next.receivedAt + clampSpoilerDelayMs(delayMs) : undefined;
}

export interface LatencySample {
  /** expo-video `currentOffsetFromLive` in seconds (now minus EXT-X-PROGRAM-DATE-TIME). */
  offsetFromLiveSeconds?: number | null;
  /** expo-video `currentLiveTimestamp` in ms since epoch. */
  liveTimestampMs?: number | null;
  now: number;
}

export interface SpoilerDelay {
  delayMs: number;
  source: 'measured' | 'default';
}

/** Anything above this is treated as a bad sample (stalled clock, paused far behind) rather than latency. */
const MAX_PLAUSIBLE_LATENCY_MS = 120_000;

/** The measured video delay if the player reports one, else the default. Always clamped. */
export function resolveSpoilerDelay(sample: LatencySample): SpoilerDelay {
  const fromOffset = typeof sample.offsetFromLiveSeconds === 'number' ? sample.offsetFromLiveSeconds * 1000 : undefined;
  const fromTimestamp = typeof sample.liveTimestampMs === 'number' && sample.liveTimestampMs > 0 ? sample.now - sample.liveTimestampMs : undefined;
  for (const measured of [fromOffset, fromTimestamp]) {
    if (measured !== undefined && Number.isFinite(measured) && measured >= 0 && measured <= MAX_PLAUSIBLE_LATENCY_MS) {
      return { delayMs: clampSpoilerDelayMs(measured), source: 'measured' };
    }
  }
  return { delayMs: DEFAULT_SPOILER_DELAY_MS, source: 'default' };
}

/**
 * Smooth successive measurements so one jittery sample does not jump the
 * delay around. Moves 30% of the way toward each new sample.
 */
export function smoothDelayMs(previousMs: number | undefined, nextMs: number, weight = 0.3): number {
  if (previousMs === undefined) return clampSpoilerDelayMs(nextMs);
  return clampSpoilerDelayMs(previousMs + (nextMs - previousMs) * weight);
}
