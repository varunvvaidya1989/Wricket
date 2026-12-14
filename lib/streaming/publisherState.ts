import { STREAM_LIMITS, type QualityProfileId } from './contract';

/**
 * Streaming-phone state machine (plan §4, §8). A pure reducer: the screen
 * feeds it user actions, publisher events and clock ticks, then performs the
 * side effects the resulting state asks for.
 *
 *   IDLE → CHECKING → READY → CONNECTING → LIVE ⇄ RECONNECTING → ENDING → ENDED
 *                                   └──────────┴────────┴──► FAILED
 *
 * Rules:
 * - Reconnects back off, and stop once STREAM_LIMITS.reconnectGraceSeconds have
 *   passed since the connection was lost (Cloudflare keeps the live input open
 *   for about that long, so viewers see "Reconnecting…" meanwhile).
 * - Once the user (or the duration limit) ends the stream, nothing restarts
 *   it: late "connected" events are ignored and ENDED is terminal.
 */

export type PublisherPhase =
  | 'IDLE'
  | 'CHECKING'
  | 'READY'
  | 'CONNECTING'
  | 'LIVE'
  | 'RECONNECTING'
  | 'ENDING'
  | 'ENDED'
  | 'FAILED';

export type PublisherEndReason = 'USER' | 'MAX_DURATION' | 'RECONNECT_EXPIRED' | 'CONNECT_FAILED' | 'ERROR';

export interface PublisherState {
  phase: PublisherPhase;
  profileId: QualityProfileId;
  /** When CONNECTING started (ms). */
  connectingSince?: number;
  /** First time the stream reached LIVE (ms). Kept across reconnects. */
  liveSince?: number;
  /** When the current connection loss started (ms). */
  reconnectingSince?: number;
  /** App-driven reconnect attempts in the current loss. */
  reconnectAttempts: number;
  /** True when the publisher gave up retrying and the app must restart it. */
  retryPending: boolean;
  /** Earliest time (ms) for the next app-driven attempt. */
  nextReconnectAt?: number;
  /** Set once the stream is being ended on purpose. Never cleared. */
  stopRequested: boolean;
  endReason?: PublisherEndReason;
  endedAt?: number;
  /** Safe, user-facing message. Never contains credentials. */
  error?: string;
}

export type PublisherAction =
  | { type: 'CHECK' }
  | { type: 'CHECK_PASSED' }
  | { type: 'CHECK_FAILED'; error: string }
  | { type: 'SELECT_PROFILE'; profileId: QualityProfileId }
  | { type: 'GO_LIVE'; at: number }
  | { type: 'CONNECTED'; at: number }
  /** willRetry: the publisher library is already retrying on its own. */
  | { type: 'CONNECTION_LOST'; at: number; willRetry: boolean }
  | { type: 'RECONNECT_ATTEMPTED'; at: number }
  | { type: 'PROFILE_CHANGED'; profileId: QualityProfileId }
  | { type: 'TICK'; at: number }
  | { type: 'END'; at: number }
  | { type: 'STOPPED'; at: number }
  | { type: 'FAIL'; error: string; at: number }
  | { type: 'RESET' };

export const PUBLISHER_TIMING = {
  /** Give up on the very first connection after this long. */
  connectTimeoutMs: 30_000,
  reconnectBaseDelayMs: 1_000,
  reconnectMaxDelayMs: 15_000,
  reconnectGraceMs: STREAM_LIMITS.reconnectGraceSeconds * 1_000,
  maxDurationMs: STREAM_LIMITS.maxDurationMinutes * 60_000,
} as const;

export function createPublisherState(profileId: QualityProfileId = 'STANDARD'): PublisherState {
  return { phase: 'IDLE', profileId, reconnectAttempts: 0, retryPending: false, stopRequested: false };
}

/** Exponential backoff: 1 s, 2 s, 4 s, 8 s, then 15 s. */
export function reconnectDelayMs(attempt: number): number {
  return Math.min(PUBLISHER_TIMING.reconnectBaseDelayMs * 2 ** Math.max(0, attempt), PUBLISHER_TIMING.reconnectMaxDelayMs);
}

const ACTIVE: readonly PublisherPhase[] = ['CONNECTING', 'LIVE', 'RECONNECTING'];

/** The camera is (or is trying to be) on air. */
export function isStreamActive(state: PublisherState): boolean {
  return ACTIVE.includes(state.phase);
}

/** Keep the screen awake and landscape for these phases. */
export function needsProductionMode(state: PublisherState): boolean {
  return state.phase === 'READY' || isStreamActive(state) || state.phase === 'ENDING';
}

function fail(state: PublisherState, reason: PublisherEndReason, error: string, at?: number): PublisherState {
  return {
    ...state,
    phase: 'FAILED',
    endReason: reason,
    error,
    endedAt: at,
    retryPending: false,
    nextReconnectAt: undefined,
  };
}

function clearReconnect(state: PublisherState): PublisherState {
  return { ...state, reconnectingSince: undefined, reconnectAttempts: 0, retryPending: false, nextReconnectAt: undefined };
}

export function publisherReducer(state: PublisherState, action: PublisherAction): PublisherState {
  switch (action.type) {
    case 'CHECK':
      return state.phase === 'IDLE' ? { ...state, phase: 'CHECKING', error: undefined } : state;

    case 'CHECK_PASSED':
      return state.phase === 'CHECKING' ? { ...state, phase: 'READY' } : state;

    case 'CHECK_FAILED':
      return state.phase === 'CHECKING' ? fail(state, 'ERROR', action.error) : state;

    case 'SELECT_PROFILE':
      // Chosen by the streamer before going live only.
      return ['IDLE', 'CHECKING', 'READY'].includes(state.phase) ? { ...state, profileId: action.profileId } : state;

    case 'GO_LIVE':
      if (state.phase !== 'READY' || state.stopRequested) return state;
      return clearReconnect({ ...state, phase: 'CONNECTING', connectingSince: action.at, error: undefined, endReason: undefined });

    case 'CONNECTED':
      if (state.stopRequested) return state;
      if (state.phase === 'CONNECTING' || state.phase === 'RECONNECTING') {
        return clearReconnect({ ...state, phase: 'LIVE', liveSince: state.liveSince ?? action.at });
      }
      return state;

    case 'CONNECTION_LOST': {
      if (state.stopRequested) return state;
      if (state.phase === 'LIVE') {
        return {
          ...state,
          phase: 'RECONNECTING',
          reconnectingSince: action.at,
          reconnectAttempts: 0,
          retryPending: !action.willRetry,
          nextReconnectAt: action.willRetry ? undefined : action.at + reconnectDelayMs(0),
        };
      }
      if (state.phase === 'RECONNECTING') {
        return {
          ...state,
          retryPending: !action.willRetry,
          nextReconnectAt: action.willRetry ? undefined : action.at + reconnectDelayMs(state.reconnectAttempts),
        };
      }
      if (state.phase === 'CONNECTING' && !action.willRetry) {
        return fail(state, 'CONNECT_FAILED', 'Could not reach the live video server. Check your connection and try again.', action.at);
      }
      return state;
    }

    case 'RECONNECT_ATTEMPTED':
      if (state.phase !== 'RECONNECTING' || state.stopRequested) return state;
      return { ...state, reconnectAttempts: state.reconnectAttempts + 1, retryPending: false, nextReconnectAt: undefined };

    case 'PROFILE_CHANGED':
      return isStreamActive(state) ? { ...state, profileId: action.profileId } : state;

    case 'TICK': {
      if (state.phase === 'CONNECTING' && state.connectingSince !== undefined
        && action.at - state.connectingSince >= PUBLISHER_TIMING.connectTimeoutMs) {
        return fail(state, 'CONNECT_FAILED', 'Could not reach the live video server. Check your connection and try again.', action.at);
      }
      if (state.phase === 'RECONNECTING' && state.reconnectingSince !== undefined
        && action.at - state.reconnectingSince >= PUBLISHER_TIMING.reconnectGraceMs) {
        return fail(state, 'RECONNECT_EXPIRED', 'The connection was lost for too long, so the stream stopped.', action.at);
      }
      if ((state.phase === 'LIVE' || state.phase === 'RECONNECTING') && state.liveSince !== undefined
        && action.at - state.liveSince >= PUBLISHER_TIMING.maxDurationMs) {
        return { ...clearReconnect(state), phase: 'ENDING', stopRequested: true, endReason: 'MAX_DURATION' };
      }
      return state;
    }

    case 'END':
      if (!isStreamActive(state)) return state;
      return { ...clearReconnect(state), phase: 'ENDING', stopRequested: true, endReason: 'USER' };

    case 'STOPPED':
      return state.phase === 'ENDING' ? { ...state, phase: 'ENDED', endedAt: action.at } : state;

    case 'FAIL':
      if (state.phase === 'ENDED' || state.phase === 'FAILED' || state.phase === 'IDLE') return state;
      if (state.phase === 'ENDING') return { ...state, phase: 'ENDED', endedAt: action.at };
      return fail(state, 'ERROR', action.error, action.at);

    case 'RESET':
      // Only a failed attempt can be retried. ENDED is terminal by design.
      return state.phase === 'FAILED' ? createPublisherState(state.profileId) : state;
  }
}

/** The app should restart the publisher now (the library stopped retrying). */
export function shouldAttemptReconnect(state: PublisherState, now: number): boolean {
  return state.phase === 'RECONNECTING'
    && !state.stopRequested
    && state.retryPending
    && state.nextReconnectAt !== undefined
    && now >= state.nextReconnectAt
    && state.reconnectingSince !== undefined
    && now - state.reconnectingSince < PUBLISHER_TIMING.reconnectGraceMs;
}

/** Whole seconds on air, from first LIVE to now (or to the end). */
export function liveElapsedSeconds(state: PublisherState, now: number): number {
  if (state.liveSince === undefined) return 0;
  const until = state.endedAt ?? now;
  return Math.max(0, Math.floor((until - state.liveSince) / 1_000));
}

/** Seconds left before a reconnect gives up, for the "Reconnecting…" banner. */
export function reconnectSecondsLeft(state: PublisherState, now: number): number {
  if (state.phase !== 'RECONNECTING' || state.reconnectingSince === undefined) return 0;
  return Math.max(0, Math.ceil((state.reconnectingSince + PUBLISHER_TIMING.reconnectGraceMs - now) / 1_000));
}
