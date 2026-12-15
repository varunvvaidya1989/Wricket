import { useCallback, useEffect, useRef, useState } from 'react';

import { streamApi } from '@/lib/streaming/streamApi';

import {
  INITIAL_SIGNED_PLAYBACK,
  signedPlaybackFailed,
  signedPlaybackPlayerError,
  signedPlaybackPlaying,
  signedPlaybackRequested,
  signedPlaybackSucceeded,
  signedRefreshDelayMs,
  type PlaybackKind,
  type SignedPlaybackState,
} from './signedPlayback';

export interface SignedPlayback {
  state: SignedPlaybackState;
  /** The player failed. True when a fresh URL is being fetched (once per playing stretch). */
  onPlayerError: () => boolean;
  /** The video is playing. */
  onPlaying: () => void;
  /** Viewer pressed Retry: start over. */
  retry: () => void;
}

/**
 * Signed, short-lived playback URL for a non-public stream: fetched from
 * stream-playback, refreshed before it expires and once after a player error.
 * Pass `kind` undefined (public stream, or nothing to play) to do nothing.
 */
export function useSignedPlayback(streamId: string, kind: PlaybackKind | undefined): SignedPlayback {
  const [state, setState] = useState<SignedPlaybackState>(INITIAL_SIGNED_PLAYBACK);
  const stateRef = useRef(state);
  stateRef.current = state;
  const request = useRef(0);

  const fetchUrl = useCallback(async () => {
    if (!kind) return;
    const id = ++request.current;
    setState(signedPlaybackRequested);
    try {
      const response = await streamApi.playback(streamId, kind);
      if (id === request.current) setState(current => signedPlaybackSucceeded(current, response));
    } catch {
      if (id === request.current) setState(current => signedPlaybackFailed(current, Date.now()));
    }
  }, [kind, streamId]);

  useEffect(() => {
    const requests = request;
    setState(INITIAL_SIGNED_PLAYBACK);
    if (!kind) return;
    void fetchUrl();
    return () => { requests.current += 1; };
  }, [fetchUrl, kind]);

  // Before expiry (or after a failed refresh while the old URL still plays), ask again.
  useEffect(() => {
    if (!kind || state.status !== 'ready') return;
    const delay = state.retryInMs ?? signedRefreshDelayMs(state.expiresAt, Date.now());
    if (delay === undefined) return;
    const timer = setTimeout(() => { void fetchUrl(); }, delay);
    return () => clearTimeout(timer);
  }, [fetchUrl, kind, state.expiresAt, state.retryInMs, state.status, state.url]);

  const onPlayerError = useCallback(() => {
    if (!kind) return false;
    const result = signedPlaybackPlayerError(stateRef.current);
    if (!result.refresh) return false;
    setState(result.state);
    void fetchUrl();
    return true;
  }, [fetchUrl, kind]);

  const onPlaying = useCallback(() => setState(signedPlaybackPlaying), []);
  const retry = useCallback(() => {
    if (!kind) return;
    setState(INITIAL_SIGNED_PLAYBACK);
    void fetchUrl();
  }, [fetchUrl, kind]);

  return { state, onPlayerError, onPlaying, retry };
}
