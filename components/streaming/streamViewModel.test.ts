import { describe, expect, it } from 'vitest';

import type { MatchStream } from '@/lib/streaming/contract';
import type { CloudLiveMatch, CloudMatchEvent } from '@/lib/supabase/liveMatchApi';

import { hasLiveVideo, scoreBugAccessibilityLabel, scoreBugSnapshot, streamViewState, videoFrameShape, watchLink } from './streamViewModel';

const stream = (overrides: Partial<MatchStream>): MatchStream => ({
  id: 's1', matchId: 'm1', sport: 'CRICKET', status: 'LIVE', visibility: 'PUBLIC', createdAt: '2026-12-14T10:00:00Z',
  playbackUrl: 'https://customer.example/live.m3u8', ...overrides,
});

describe('streamViewState', () => {
  it('shows "Starting soon" before the stream is live or has a URL', () => {
    expect(streamViewState(stream({ status: 'CREATED' }))).toMatchObject({ kind: 'starting', title: 'Starting soon', showScoreBug: false });
    expect(streamViewState(stream({ status: 'LIVE', playbackUrl: undefined })).kind).toBe('starting');
  });

  it('plays the live URL with the score bug', () => {
    expect(streamViewState(stream({}))).toMatchObject({ kind: 'live', source: 'https://customer.example/live.m3u8', showScoreBug: true, badge: 'LIVE' });
  });

  it('keeps the player mounted while reconnecting, even after a player error', () => {
    expect(streamViewState(stream({ status: 'RECONNECTING' }), { playerError: true }))
      .toMatchObject({ kind: 'reconnecting', source: 'https://customer.example/live.m3u8', title: 'Reconnecting…' });
  });

  it('shows replay coming soon after the end, then the replay without the live score bug', () => {
    expect(streamViewState(stream({ status: 'ENDED' }))).toMatchObject({ kind: 'ended', title: 'Stream ended', detail: 'Replay coming soon.' });
    expect(streamViewState(stream({ status: 'ENDED', replayUrl: 'https://customer.example/replay.m3u8' })))
      .toMatchObject({ kind: 'replay', source: 'https://customer.example/replay.m3u8', showScoreBug: false, badge: 'REPLAY' });
  });

  it('shows "Video unavailable" with retry for failures and player errors', () => {
    expect(streamViewState(stream({ status: 'FAILED' }))).toMatchObject({ kind: 'unavailable', title: 'Video unavailable', retry: true });
    expect(streamViewState(stream({}), { playerError: true })).toMatchObject({ kind: 'unavailable', retry: true });
    expect(streamViewState(stream({ status: 'ENDED', replayUrl: 'r' }), { playerError: true }).kind).toBe('unavailable');
  });

  it('degrades on web browsers without HLS support, with no pointless retry', () => {
    const state = streamViewState(stream({}), { hlsSupported: false });
    expect(state).toMatchObject({ kind: 'unavailable', retry: false });
    expect(state.detail).toMatch(/cannot play live video/);
  });

  it('flags live video for the card badge only while live or reconnecting', () => {
    expect(hasLiveVideo(stream({}))).toBe(true);
    expect(hasLiveVideo(stream({ status: 'RECONNECTING' }))).toBe(true);
    expect(hasLiveVideo(stream({ status: 'ENDED' }))).toBe(false);
    expect(hasLiveVideo(undefined)).toBe(false);
  });
});

const ball = (sequence: number, over: number, legal: number, payload: Record<string, unknown> = {}): CloudMatchEvent => ({
  id: `e${sequence}`, sequence, kind: 'BALL_RECORDED', createdAt: '2026-12-14T10:00:00Z',
  payload: { innings_id: 'i1', over_no: over, legal_ball_in_over: legal, runs_bat: 0, runs_extra: 0, is_legal: true, is_wicket: false, striker_id: 'p1', non_striker_id: 'p2', bowler_id: 'p3', ...payload },
});

const match = (overrides: Partial<CloudLiveMatch> = {}): CloudLiveMatch => ({
  id: 'm1', tournamentName: 'Cup', format: 'T20', status: 'IN_PROGRESS', rules: { oversPerInnings: 20 },
  teamA: { id: 'a', name: 'Avengers', shortName: 'AVG' }, teamB: { id: 'b', name: 'Bulls', shortName: 'BUL' },
  innings: { id: 'i1', sequence: 1, battingTeamId: 'b', isFollowOn: false },
  allInnings: [{ id: 'i1', sequence: 1, battingTeamId: 'b', isFollowOn: false, status: 'IN_PROGRESS', totalRuns: 42, totalWickets: 2, totalBalls: 20 }],
  score: { runs: 42, wickets: 2, legalBalls: 20, latestSequence: 5 },
  // Commentary arrives newest first.
  commentary: [ball(5, 3, 2, { is_wicket: true, out_player_id: 'p1' }), ball(4, 3, 1, { runs_bat: 4 }), ball(3, 2, 6)],
  scorecard: {}, playerNames: { p3: 'Asha' }, ...overrides,
});

describe('scoreBugSnapshot', () => {
  it('builds the bug for the batting side with the current over', () => {
    const snapshot = scoreBugSnapshot(match())!;
    expect(snapshot).toMatchObject({ batting: 'BUL', bowling: 'AVG', runs: 42, wickets: 2, overs: '3.2' });
    expect(snapshot.balls.map(item => item.label)).toEqual(['4', 'W']);
    expect(scoreBugAccessibilityLabel(snapshot)).toBe('Score on video: BUL 42 for 2 after 3.2 overs, versus AVG. Batting: Batter 0 off 0. Bowling: Asha 1 for 4. This over: 4, W.');
  });

  it('shows the not-out pair and the bowler with innings figures, like a TV score bar', () => {
    const snapshot = scoreBugSnapshot(match({
      innings: { id: 'i1', sequence: 2, battingTeamId: 'b', isFollowOn: false, target: 150 },
      commentary: [ball(6, 3, 3, { runs_bat: 1, striker_id: 'p4' }), ball(5, 3, 2, { is_wicket: true, out_player_id: 'p1' }), ball(4, 3, 1, { runs_bat: 4 }), ball(3, 2, 6)],
      playerNames: { p2: 'Ravi', p3: 'Asha', p4: 'Kiran' },
    }))!;
    expect(snapshot.batters).toEqual([
      { id: 'p4', name: 'Kiran', runs: 1, balls: 1 },
      { id: 'p2', name: 'Ravi', runs: 0, balls: 0 },
    ]);
    expect(snapshot.bowler).toEqual({ name: 'Asha', wickets: 1, runs: 5, overs: '0.4' });
    expect(snapshot.target).toBe(150);
  });

  it('drops a batter dismissed on the latest ball', () => {
    expect(scoreBugSnapshot(match({ playerNames: { p2: 'Ravi' } }))!.batters.map(batter => batter.name)).toEqual(['Ravi']);
  });

  it('changes its key when the score changes and is absent before the first innings', () => {
    expect(scoreBugSnapshot(match())!.key).not.toBe(scoreBugSnapshot(match({ score: { runs: 43, wickets: 2, legalBalls: 21, latestSequence: 6 } }))!.key);
    expect(scoreBugSnapshot(match({ innings: null }))).toBeUndefined();
  });
});

describe('watchLink', () => {
  it('offers the live video while on air or reconnecting', () => {
    expect(watchLink({ status: 'LIVE' })?.label).toBe('Watch live');
    expect(watchLink({ status: 'RECONNECTING' })?.label).toBe('Watch live');
  });
  it('offers the replay only once an ended stream has a recording', () => {
    expect(watchLink({ status: 'ENDED', replayUrl: 'https://example.com/r.m3u8' })?.label).toBe('Watch replay');
    expect(watchLink({ status: 'ENDED' })).toBeUndefined();
  });
  it('offers nothing before going live, after a failure or without a stream', () => {
    expect(watchLink({ status: 'CREATED' })).toBeUndefined();
    expect(watchLink({ status: 'FAILED', replayUrl: 'https://example.com/r.m3u8' })).toBeUndefined();
    expect(watchLink(undefined)).toBeUndefined();
  });
});

describe('videoFrameShape', () => {
  it('keeps the 16:9 frame until the size is known', () => {
    for (const size of [undefined, null, { width: 0, height: 0 }, { width: Number.NaN, height: 720 }]) {
      expect(videoFrameShape(size)).toEqual({ aspectRatio: 16 / 9, fullscreenOrientation: 'landscape' });
    }
  });
  it('fits landscape video and goes landscape in fullscreen', () => {
    expect(videoFrameShape({ width: 854, height: 480 })).toEqual({ aspectRatio: 854 / 480, fullscreenOrientation: 'landscape' });
  });
  it('gives upright phone video an upright box, capped at 3:4, and portrait fullscreen', () => {
    expect(videoFrameShape({ width: 720, height: 1280 })).toEqual({ aspectRatio: 3 / 4, fullscreenOrientation: 'portrait' });
    expect(videoFrameShape({ width: 900, height: 1000 })).toEqual({ aspectRatio: 0.9, fullscreenOrientation: 'portrait' });
  });
});
