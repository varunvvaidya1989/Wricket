import { describe, expect, it } from 'vitest';

import type { MatchStream } from '@/lib/streaming/contract';
import { requiresSignedPlayback } from '@/lib/streaming/contract';

import {
  INITIAL_SIGNED_PLAYBACK,
  SIGNED_URL_RETRY_MS,
  signedPlaybackFailed,
  signedPlaybackKind,
  signedPlaybackPlayerError,
  signedPlaybackPlaying,
  signedPlaybackRequested,
  signedPlaybackSucceeded,
  signedRefreshDelayMs,
  withSignedSource,
} from './signedPlayback';
import { streamViewState } from './streamViewModel';

const NOW = Date.parse('2026-12-14T10:00:00Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();

const stream = (overrides: Partial<MatchStream>): MatchStream => ({
  id: 's1', matchId: 'm1', sport: 'CRICKET', status: 'LIVE', visibility: 'TOURNAMENT',
  playbackUrl: 'https://stored/live.m3u8', replayUrl: 'https://stored/replay.m3u8', createdAt: at(0), ...overrides,
});

describe('signed playback scope', () => {
  it('applies to non-public streams only', () => {
    expect(requiresSignedPlayback('PUBLIC')).toBe(false);
    expect(requiresSignedPlayback('TOURNAMENT')).toBe(true);
    expect(requiresSignedPlayback('FOLLOWERS')).toBe(true);
  });

  it('asks for the live URL while live or reconnecting and the replay URL after the end', () => {
    expect(signedPlaybackKind(streamViewState(stream({ status: 'LIVE' })))).toBe('live');
    expect(signedPlaybackKind(streamViewState(stream({ status: 'RECONNECTING' })))).toBe('live');
    expect(signedPlaybackKind(streamViewState(stream({ status: 'ENDED' })))).toBe('replay');
    expect(signedPlaybackKind(streamViewState(stream({ status: 'ENDED', replayUrl: undefined })))).toBeUndefined();
    expect(signedPlaybackKind(streamViewState(stream({ status: 'CREATED' })))).toBeUndefined();
    expect(signedPlaybackKind(streamViewState(stream({ status: 'FAILED' })))).toBeUndefined();
    expect(signedPlaybackKind(streamViewState(stream({ status: 'LIVE' }), { hlsSupported: false }))).toBeUndefined();
  });
});

describe('signedRefreshDelayMs', () => {
  it('refreshes a minute before expiry', () => {
    expect(signedRefreshDelayMs(at(4 * 60 * 60_000), NOW)).toBe(4 * 60 * 60_000 - 60_000);
  });

  it('refreshes at half the remaining time for short-lived URLs', () => {
    expect(signedRefreshDelayMs(at(60_000), NOW)).toBe(30_000);
  });

  it('refreshes now when already expired and ignores unreadable expiries', () => {
    expect(signedRefreshDelayMs(at(-5_000), NOW)).toBe(0);
    expect(signedRefreshDelayMs('soon', NOW)).toBeUndefined();
    expect(signedRefreshDelayMs(undefined, NOW)).toBeUndefined();
  });

  it('never exceeds the timer limit', () => {
    expect(signedRefreshDelayMs(at(90 * 24 * 60 * 60_000), NOW)).toBe(2_147_483_647);
  });
});

describe('signed playback state', () => {
  const ready = signedPlaybackSucceeded(signedPlaybackRequested(INITIAL_SIGNED_PLAYBACK), { url: 'https://signed/1', expiresAt: at(4 * 60 * 60_000) });

  it('loads, then refreshes while the old URL keeps playing', () => {
    expect(signedPlaybackRequested(INITIAL_SIGNED_PLAYBACK).status).toBe('loading');
    expect(ready).toMatchObject({ status: 'ready', url: 'https://signed/1' });
    const refreshing = signedPlaybackRequested(ready);
    expect(refreshing).toMatchObject({ status: 'refreshing', url: 'https://signed/1' });
    expect(signedPlaybackSucceeded(refreshing, { url: 'https://signed/2', expiresAt: at(1) })).toMatchObject({ status: 'ready', url: 'https://signed/2' });
  });

  it('fails without a usable URL, and keeps a valid one with a retry', () => {
    expect(signedPlaybackFailed(signedPlaybackRequested(INITIAL_SIGNED_PLAYBACK), NOW).status).toBe('failed');
    expect(signedPlaybackFailed(signedPlaybackRequested(ready), NOW)).toMatchObject({ status: 'ready', url: 'https://signed/1', retryInMs: SIGNED_URL_RETRY_MS });
    const nearlyExpired = { ...ready, expiresAt: at(5_000) };
    expect(signedPlaybackFailed(signedPlaybackRequested(nearlyExpired), NOW).status).toBe('failed');
  });

  it('refreshes once after a player error, then gives up until the video plays again', () => {
    const first = signedPlaybackPlayerError(ready);
    expect(first.refresh).toBe(true);
    const second = signedPlaybackPlayerError(first.state);
    expect(second.refresh).toBe(false);
    expect(signedPlaybackPlayerError(signedPlaybackPlaying(second.state)).refresh).toBe(true);
    expect(signedPlaybackPlaying(ready)).toBe(ready);
  });
});

describe('withSignedSource', () => {
  const live = streamViewState(stream({ status: 'LIVE' }));

  it('plays the signed URL instead of the stored one', () => {
    const view = withSignedSource(live, { status: 'ready', url: 'https://signed/1', errorRefreshUsed: false });
    expect(view).toMatchObject({ kind: 'live', source: 'https://signed/1', showScoreBug: true });
    expect(withSignedSource(live, { status: 'refreshing', url: 'https://signed/1', errorRefreshUsed: false }).source).toBe('https://signed/1');
  });

  it('never plays the stored URL while the signed one loads', () => {
    const view = withSignedSource(live, INITIAL_SIGNED_PLAYBACK);
    expect(view.source).toBeUndefined();
    expect(view.title).toBe('Connecting to the video…');
    expect(view.showScoreBug).toBe(false);
  });

  it('shows the unavailable state with Retry when the URL cannot be had', () => {
    const failed = withSignedSource(live, { status: 'failed', errorRefreshUsed: false });
    expect(failed).toMatchObject({ kind: 'unavailable', title: 'Video unavailable', retry: true });
    expect(failed.source).toBeUndefined();
    const replay = streamViewState(stream({ status: 'ENDED' }));
    expect(withSignedSource(replay, { status: 'failed', errorRefreshUsed: false }).detail).toBe('The replay could not be loaded.');
  });

  it('leaves views without video alone', () => {
    const starting = streamViewState(stream({ status: 'CREATED' }));
    expect(withSignedSource(starting, { status: 'failed', errorRefreshUsed: false })).toBe(starting);
  });
});
