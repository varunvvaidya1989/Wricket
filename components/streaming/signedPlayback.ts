import type { StreamPlaybackRequest } from '@/lib/streaming/contract';

import type { StreamViewState } from './streamViewModel';

/**
 * Signed playback for non-public streams (scaling stage 1), kept pure so it can
 * be tested: which URL kind to ask for, when to ask again, how to react to
 * failures, and what the player shows meanwhile.
 */

export type PlaybackKind = StreamPlaybackRequest['kind'];

export interface SignedPlaybackState {
  status: 'loading' | 'ready' | 'refreshing' | 'failed';
  url?: string;
  expiresAt?: string;
  /** The one refresh allowed after a player error has been used (reset once the video plays). */
  errorRefreshUsed: boolean;
  /** A refresh failed while the current URL is still valid: try again after this many ms. */
  retryInMs?: number;
}

/** Ask for a new URL this long before the current one expires. */
export const SIGNED_URL_REFRESH_MARGIN_MS = 60_000;
/** After a failed refresh, while the old URL still plays, try again after this long. */
export const SIGNED_URL_RETRY_MS = 15_000;
/** setTimeout cannot wait longer than this. */
const MAX_TIMER_MS = 2_147_483_647;

export const INITIAL_SIGNED_PLAYBACK: SignedPlaybackState = { status: 'loading', errorRefreshUsed: false };

/** Which signed URL a view needs: the live input or the recording. Undefined when nothing plays. */
export function signedPlaybackKind(view: Pick<StreamViewState, 'kind' | 'source'>): PlaybackKind | undefined {
  if (!view.source) return undefined;
  if (view.kind === 'replay') return 'replay';
  if (view.kind === 'live' || view.kind === 'reconnecting') return 'live';
  return undefined;
}

/**
 * Milliseconds until the URL should be refreshed: a minute before it expires
 * (half the remaining time for short-lived URLs), now if it already expired.
 * Undefined for an unreadable expiry (the player-error refresh still applies).
 */
export function signedRefreshDelayMs(expiresAt: string | undefined, now: number): number | undefined {
  if (!expiresAt) return undefined;
  const expires = Date.parse(expiresAt);
  if (!Number.isFinite(expires)) return undefined;
  const remaining = expires - now;
  if (remaining <= 0) return 0;
  const delay = remaining > 2 * SIGNED_URL_REFRESH_MARGIN_MS ? remaining - SIGNED_URL_REFRESH_MARGIN_MS : remaining / 2;
  return Math.min(Math.round(delay), MAX_TIMER_MS);
}

export function signedPlaybackRequested(state: SignedPlaybackState): SignedPlaybackState {
  return { ...state, status: state.url ? 'refreshing' : 'loading', retryInMs: undefined };
}

export function signedPlaybackSucceeded(state: SignedPlaybackState, response: { url: string; expiresAt: string }): SignedPlaybackState {
  return { ...state, status: 'ready', url: response.url, expiresAt: response.expiresAt, retryInMs: undefined };
}

/** A failed request keeps a still-valid URL playing and retries later; otherwise the video is unavailable. */
export function signedPlaybackFailed(state: SignedPlaybackState, now: number): SignedPlaybackState {
  const expires = state.expiresAt ? Date.parse(state.expiresAt) : NaN;
  if (state.url && Number.isFinite(expires) && expires - now > SIGNED_URL_RETRY_MS) {
    return { ...state, status: 'ready', retryInMs: SIGNED_URL_RETRY_MS };
  }
  return { ...state, status: 'failed', retryInMs: undefined };
}

/**
 * The player failed on the signed URL: the first time, get a fresh URL (the
 * token may have expired); after that, give up until the viewer retries.
 */
export function signedPlaybackPlayerError(state: SignedPlaybackState): { state: SignedPlaybackState; refresh: boolean } {
  if (state.errorRefreshUsed) return { state, refresh: false };
  return { state: { ...state, errorRefreshUsed: true }, refresh: true };
}

/** The video plays again: a later error may use its one refresh again. */
export function signedPlaybackPlaying(state: SignedPlaybackState): SignedPlaybackState {
  return state.errorRefreshUsed ? { ...state, errorRefreshUsed: false } : state;
}

/**
 * What the player shows for a signed stream: the signed URL instead of the
 * stored one, a connecting message while it is fetched, and the existing
 * "Video unavailable" state (with Retry) when it cannot be had.
 */
export function withSignedSource(view: StreamViewState, state: SignedPlaybackState): StreamViewState {
  if (!view.source) return view;
  if (state.url && (state.status === 'ready' || state.status === 'refreshing')) return { ...view, source: state.url };
  if (state.status === 'failed') {
    return {
      kind: 'unavailable', title: 'Video unavailable', detail: view.kind === 'replay' ? 'The replay could not be loaded.' : 'The video could not be loaded.',
      retry: true, showScoreBug: false, badge: 'VIDEO',
    };
  }
  return { ...view, source: undefined, title: 'Connecting to the video…', detail: undefined, retry: false, showScoreBug: false };
}
