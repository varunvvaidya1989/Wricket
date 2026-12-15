import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { pushKeyedSnapshot } from '@/components/streaming/keyedSpoilerGuard';
import { goLiveBackPath } from '@/components/streaming/publisher/publisherLogic';
import { streamReportReasonsFor } from '@/components/streaming/streamReport';
import { safeAuthReturnTo } from '@/lib/auth/returnTo';
import type { CloudScoringReplayEvent } from '@/lib/sports/scoring/cloudEvents';
import { BADMINTON_CONFIG } from '@/lib/sports/scoring/configs';
import { activePointEvents } from '@/lib/sports/scoring/cloudEvents';
import { replay } from '@/lib/sports/scoring/engine';
import { formatLiveHeadline } from '@/lib/sports/scoring/viewModel';
import {
  QUALITY_PROFILES, STREAMING_SPORTS, isLiveVideoEnabled, isStreamingSport, qualityProfilesFor, streamSportFromSportId, streamVisibilitiesFor,
  type QualityProfileId, type RacquetScoreSnapshot, type StreamSport,
} from '@/lib/streaming/contract';
import { createPublisherState, publisherReducer } from '@/lib/streaming/publisherState';
import {
  allowedProfile, createQualityMonitor, lowerProfile, observeBitrate, observeConnected, observeDrop, observeHeat, observeNetwork,
  selectInitialProfile, selectableProfiles, type HeatLevel, type NetworkKind, type QualityDecision, type QualityMonitorState,
} from '@/lib/streaming/qualitySelection';
import { buildRacquetScoreSnapshot, racquetScoreFromFeed } from '@/lib/streaming/racquetScoreSnapshot';
import { createSpoilerGuard, nextReleaseAt, releaseDue } from '@/lib/streaming/spoilerGuard';
import { STREAMING_SPORTS as SERVER_STREAMING_SPORTS, STREAM_SPORTS as SERVER_STREAM_SPORTS } from '@/supabase/functions/_shared/streaming/constants.mjs';

/**
 * Badminton live video, client side (streaming-tester): spoiler guard with
 * the real score builder under rapid rallies and undos, the guest headline
 * against the full score, quality selection invariants, return paths, the
 * flag, and client/server/database constant parity. Seeded pseudo-random
 * sequences, so every run checks the same cases and a failure is replayable.
 */

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A scorer's cloud log: points, and undos of the last active point (as SportCloudLiveScoreScreen sends them). */
function randomFeed(random: () => number, steps: number) {
  const events: CloudScoringReplayEvent[] = [];
  const logs: CloudScoringReplayEvent[][] = [];
  for (let i = 0; i < steps; i += 1) {
    const sequence = events.length + 1;
    const active = activePointEvents(events);
    // The scorer cannot record a rally after the match is over.
    if (replay(BADMINTON_CONFIG, active, { initialServer: 0, options: {} }).isComplete) break;
    if (active.length && random() < 0.2) {
      const last = [...events].reverse().find(event => event.kind === 'POINT' && active.some(point => point.sequence === event.sequence))!;
      events.push({ sequence, clientEventId: `u${sequence}`, kind: 'UNDO', payload: {}, reversesClientEventId: last.clientEventId, createdAt: '' });
    } else {
      events.push({ sequence, clientEventId: `p${sequence}`, kind: 'POINT', payload: { winner: random() < 0.5 ? 0 : 1 }, createdAt: '' });
    }
    logs.push([...events]);
  }
  return logs;
}

const feedScore = (events: readonly CloudScoringReplayEvent[], status = 'LIVE') =>
  racquetScoreFromFeed({ participantA: 'Sindhu', participantB: 'Marin', status, rulesSnapshot: {}, events }, 'BADMINTON')!;

describe('spoiler guard with the real racquet score under rapid rallies and undos', () => {
  it('never shows a score before the delay and always shows the newest one that is due (200 seeded runs)', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const random = rng(seed);
      const delay = 2_000 + Math.floor(random() * 20_000);
      const logs = randomFeed(random, 10 + Math.floor(random() * 40));
      let state = createSpoilerGuard<RacquetScoreSnapshot>();
      // The model: every snapshot that differs from the newest pushed one, with its arrival time.
      const pushed: { key: string; at: number }[] = [];
      let now = 0;
      let lastCheck = 0;
      for (const events of logs) {
        // Rallies arrive 0-6 s apart (rapid exchanges, quick undo taps, realtime bursts), never before the last timer tick.
        now = Math.max(now + Math.floor(random() * 6_000), lastCheck);
        const score = feedScore(events);
        state = pushKeyedSnapshot(state, score, now);
        if (pushed.at(-1)?.key !== score.key) pushed.push({ key: score.key, at: now });
        // The overlay timer fires at an arbitrary moment before the next rally.
        const check = now + Math.floor(random() * 3_000);
        lastCheck = check;
        state = releaseDue(state, check, delay);
        const due = pushed.filter(entry => entry.at + delay <= check);
        expect(state.shown?.key, `seed ${seed}`).toBe(due.at(-1)?.key);
      }
      // Drain: the overlay ends on exactly the live score, including a final undo.
      for (let due = nextReleaseAt(state, delay); due !== undefined; due = nextReleaseAt(state, delay)) state = releaseDue(state, due, delay);
      expect(state.shown?.key, `seed ${seed}`).toBe(feedScore(logs.at(-1)!).key);
      expect(state.pending).toEqual([]);
    }
  });

  it('delays an undo even when it returns to a score that is still waiting in the buffer', () => {
    const point = (sequence: number, winner: 0 | 1): CloudScoringReplayEvent => ({ sequence, clientEventId: `p${sequence}`, kind: 'POINT', payload: { winner }, createdAt: '' });
    const e1 = [point(1, 0)];
    const e2 = [...e1, point(2, 1)];
    const e3 = [...e2, { sequence: 3, clientEventId: 'u3', kind: 'UNDO', payload: {}, reversesClientEventId: 'p2', createdAt: '' }];
    let state = createSpoilerGuard<RacquetScoreSnapshot>();
    state = pushKeyedSnapshot(state, feedScore(e1), 0);
    state = pushKeyedSnapshot(state, feedScore(e2), 500);
    state = pushKeyedSnapshot(state, feedScore(e3), 900);
    expect(state.pending.map(entry => entry.value.sides.map(side => side.currentScore).join('-'))).toEqual(['1-0', '1-1', '1-0']);
    state = releaseDue(state, 8_600, 8_000);
    expect(state.shown?.sides.map(side => side.currentScore)).toEqual(['1', '1']);
    state = releaseDue(state, 8_899, 8_000);
    expect(state.shown?.sides.map(side => side.currentScore)).toEqual(['1', '1']);
    state = releaseDue(state, 8_900, 8_000);
    expect(state.shown?.sides.map(side => side.currentScore)).toEqual(['1', '0']);
  });

  it('holds a game-winning rally and its MATCH POINT / interval tags back like any other change', () => {
    const points = (winners: (0 | 1)[]) => winners.map((winner, index): CloudScoringReplayEvent =>
      ({ sequence: index + 1, clientEventId: `p${index + 1}`, kind: 'POINT', payload: { winner }, createdAt: '' }));
    const toEleven = points(Array.from({ length: 11 }, () => 0 as const));
    const ten = feedScore(toEleven.slice(0, 10));
    const eleven = feedScore(toEleven);
    expect(eleven.context).toBe('INTERVAL');
    let state = pushKeyedSnapshot(createSpoilerGuard<RacquetScoreSnapshot>(), ten, 0);
    state = releaseDue(state, 8_000, 8_000);
    state = pushKeyedSnapshot(state, eleven, 8_100);
    expect(releaseDue(state, 16_099, 8_000).shown?.context).toBeUndefined();
    expect(releaseDue(state, 16_100, 8_000).shown?.context).toBe('INTERVAL');
  });
});

describe('guest HEADLINE score agrees with the FULL score', () => {
  // Replays every rally of 40 matches: CPU-heavy under the full parallel suite.
  it('shows the same games and points as the scorer for every rally (seeded matches)', { timeout: 60_000 }, () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = rng(1000 + seed);
      const logs = randomFeed(random, 120);
      for (const events of logs) {
        const full = feedScore(events);
        const state = replay(BADMINTON_CONFIG, activePointEvents(events), { initialServer: 0, options: {} });
        const headline = buildRacquetScoreSnapshot({
          detail: 'HEADLINE', sport: 'BADMINTON', sideNames: ['Sindhu', 'Marin'], status: full.status, headlineScore: formatLiveHeadline(BADMINTON_CONFIG, state),
        });
        expect(headline.sides.map(side => [side.unitsWon, side.currentScore]), `seed ${seed} after ${events.length} events`)
          .toEqual(full.sides.map(side => [side.unitsWon, side.currentScore]));
        expect(headline.sides.every(side => !side.serving)).toBe(true);
        expect(headline.rounds).toEqual([]);
      }
    }
  });
});

describe('quality selection for badminton', () => {
  const NETWORKS: NetworkKind[] = ['WIFI', 'CELLULAR', 'UNKNOWN'];
  const SPORTS: StreamSport[] = ['CRICKET', 'BADMINTON', 'TENNIS', 'PADEL', 'TABLE_TENNIS', 'PICKLEBALL'];

  it('never selects SMOOTH_60 automatically, whatever the measured upload', () => {
    for (const bps of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e6, 6e6, 1e9]) {
      expect(selectInitialProfile(bps)).not.toBe('SMOOTH_60');
    }
  });

  it('offers SMOOTH_60 only to racquet sports on known Wi-Fi, never on iOS, never to cricket', () => {
    for (const sport of SPORTS) {
      for (const network of NETWORKS) {
        for (const platform of ['android', 'ios', 'web', undefined]) {
          const offered = selectableProfiles(sport, network, platform).includes('SMOOTH_60');
          expect(offered, `${sport} ${network} ${platform}`).toBe(sport !== 'CRICKET' && network === 'WIFI' && platform !== 'ios');
          const chosen = allowedProfile(sport, network, 'SMOOTH_60', platform);
          expect(chosen).toBe(offered ? 'SMOOTH_60' : 'STANDARD');
        }
      }
    }
    expect(qualityProfilesFor('CRICKET')).toEqual(['STANDARD', 'DATA_SAVER', 'EMERGENCY']);
    expect(QUALITY_PROFILES.SMOOTH_60).toMatchObject({ fps: 60, width: 1280, height: 720, videoBitrate: 4_000_000, keyframeIntervalSeconds: 4 });
  });

  it('never steps up, never reaches SMOOTH_60 unless it started there, and leaves it only for STANDARD (500 seeded runs)', () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const random = rng(5000 + seed);
      const start: QualityProfileId = (['SMOOTH_60', 'STANDARD', 'DATA_SAVER', 'EMERGENCY'] as const)[Math.floor(random() * 4)];
      let state: QualityMonitorState = createQualityMonitor(start);
      let at = 0;
      const rank = (id: QualityProfileId) => ['SMOOTH_60', 'STANDARD', 'DATA_SAVER', 'EMERGENCY'].indexOf(id);
      for (let step = 0; step < 60; step += 1) {
        at += Math.floor(random() * 20_000);
        const before = state.profileId;
        const roll = random();
        let decision: QualityDecision;
        if (roll < 0.25) decision = observeDrop(state, at);
        else if (roll < 0.55) decision = observeBitrate(state, Math.floor(random() * 6_000_000), at);
        else if (roll < 0.7) decision = observeHeat(state, (['NORMAL', 'WARM', 'HOT'] as HeatLevel[])[Math.floor(random() * 3)], at);
        else if (roll < 0.85) decision = observeNetwork(state, NETWORKS[Math.floor(random() * 3)], at);
        else decision = { state: observeConnected(state) };
        state = decision.state;
        expect(rank(state.profileId), `seed ${seed}`).toBeGreaterThanOrEqual(rank(before));
        if (decision.stepDownTo) expect(decision.stepDownTo).toBe(lowerProfile(before));
        if (before === 'SMOOTH_60' && state.profileId !== 'SMOOTH_60') expect(state.profileId).toBe('STANDARD');
        if (start !== 'SMOOTH_60') expect(state.profileId).not.toBe('SMOOTH_60');
      }
    }
  });

  it('steps SMOOTH_60 down to STANDARD when warm, on mobile data, on drops and on low bitrate', () => {
    expect(observeHeat(createQualityMonitor('SMOOTH_60'), 'WARM', 0).stepDownTo).toBe('STANDARD');
    expect(observeHeat(createQualityMonitor('STANDARD'), 'WARM', 0).stepDownTo).toBeUndefined();
    expect(observeNetwork(createQualityMonitor('SMOOTH_60'), 'CELLULAR', 0).stepDownTo).toBe('STANDARD');
    expect(observeNetwork(createQualityMonitor('SMOOTH_60'), 'UNKNOWN', 0).stepDownTo).toBeUndefined();
    const dropped = observeDrop(observeDrop(createQualityMonitor('SMOOTH_60'), 0).state, 1_000);
    expect(dropped.stepDownTo).toBe('STANDARD');
    let low = observeBitrate(createQualityMonitor('SMOOTH_60'), 2_000_000, 0);
    low = observeBitrate(low.state, 2_000_000, 20_000);
    expect(low.stepDownTo).toBe('STANDARD');
  });

  it('the publisher never takes an automatic switch to SMOOTH_60', () => {
    const live = { ...createPublisherState('STANDARD'), phase: 'LIVE' as const };
    expect(publisherReducer(live, { type: 'PROFILE_CHANGED', profileId: 'SMOOTH_60' }).profileId).toBe('STANDARD');
    expect(publisherReducer({ ...live, profileId: 'SMOOTH_60' }, { type: 'PROFILE_CHANGED', profileId: 'STANDARD' }).profileId).toBe('STANDARD');
  });
});

describe('guest routes and return paths', () => {
  const SSM = '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';

  it('lets a guest come back to the badminton watch or feed page after signing in, and nothing looser', () => {
    for (const sport of ['badminton', 'tennis', 'padel', 'table-tennis', 'pickleball']) {
      expect(safeAuthReturnTo(`/${sport}/match/${SSM}/watch`)).toBe(`/${sport}/match/${SSM}/watch`);
      expect(safeAuthReturnTo(`/${sport}/match/${SSM}/feed`)).toBe(`/${sport}/match/${SSM}/feed`);
    }
    // The watch page's "Sign in for the full scorecard" link (encoded as a route param).
    expect(safeAuthReturnTo(encodeURIComponent(`/badminton/match/${SSM}/feed`))).toBe(`/badminton/match/${SSM}/feed`);
    for (const unsafe of [
      `/badminton/match/${SSM}/stream`, `/badminton/match/${SSM}/score`, `/wricket/match/${SSM}/watch`, `/squash/match/${SSM}/watch`,
      `/badminton/match/../../account/watch`, `/badminton/match/${SSM}/watch/`, `/badminton/match/${SSM}/watch?x=1`, `//evil.example/badminton/match/x/watch`,
      `https://evil.example/badminton/match/${SSM}/watch`, `/badminton/match/${SSM}%2F..%2F..%2Faccount/watch`, `/Badminton/match/${SSM}/watch`,
    ]) {
      expect(safeAuthReturnTo(unsafe), unsafe).toBeUndefined();
    }
  });

  it('maps every sport route to its StreamSport, and only badminton (and cricket) may go live', () => {
    expect(['wricket', 'badminton', 'tennis', 'padel', 'table-tennis', 'pickleball'].map(streamSportFromSportId))
      .toEqual([undefined, 'BADMINTON', 'TENNIS', 'PADEL', 'TABLE_TENNIS', 'PICKLEBALL']);
    expect(streamSportFromSportId('cricket')).toBe('CRICKET');
    expect(['BADMINTON', 'TENNIS', 'PADEL', 'TABLE_TENNIS', 'PICKLEBALL'].filter(sport => isStreamingSport(sport as StreamSport))).toEqual(['BADMINTON']);
    expect(goLiveBackPath('BADMINTON', SSM)).toBe(`/badminton/match/${SSM}/score`);
    expect(goLiveBackPath('TABLE_TENNIS', SSM)).toBe(`/table-tennis/match/${SSM}/score`);
    expect(goLiveBackPath('CRICKET', SSM)).toBeUndefined();
  });

  it('offers friendlies only the players audience, and competition matches no FOLLOWERS', () => {
    expect(streamVisibilitiesFor('BADMINTON', { friendly: true })).toEqual(['TOURNAMENT']);
    expect(streamVisibilitiesFor('BADMINTON', { friendly: false })).toEqual(['PUBLIC', 'TOURNAMENT']);
    expect(streamVisibilitiesFor('CRICKET', { friendly: true })).toEqual(['PUBLIC', 'TOURNAMENT', 'FOLLOWERS']);
  });

  it('offers "Not this match" instead of "Not cricket" for badminton reports, cricket unchanged', () => {
    expect(streamReportReasonsFor('BADMINTON').map(item => item.reason)).toEqual(['INAPPROPRIATE', 'NOT_THIS_MATCH', 'PRIVACY', 'COPYRIGHT', 'OTHER']);
    expect(streamReportReasonsFor('BADMINTON').find(item => item.reason === 'NOT_THIS_MATCH')?.label).toBe('Not this match');
    expect(streamReportReasonsFor('CRICKET').map(item => item.reason)).toEqual(['INAPPROPRIATE', 'NOT_CRICKET', 'PRIVACY', 'COPYRIGHT', 'OTHER']);
  });
});

describe('flag off and constant parity', () => {
  it('enables live video only for exactly "true"', () => {
    for (const value of [undefined, '', 'false', '1', 'TRUE', 'yes', ' true']) {
      expect(isLiveVideoEnabled({ EXPO_PUBLIC_ENABLE_LIVE_VIDEO: value }), String(value)).toBe(false);
    }
    expect(isLiveVideoEnabled({ EXPO_PUBLIC_ENABLE_LIVE_VIDEO: 'true' })).toBe(true);
  });

  it('gates every new live video entry point behind isLiveVideoEnabled()', () => {
    // No React renderer in this repo; check the gate is in the code path of each entry point.
    const read = (path: string) => readFileSync(resolve(__dirname, '../../..', path), 'utf8');
    const gated: Record<string, RegExp> = {
      'app/badminton/match/[id]/watch.tsx': /const enabled = isLiveVideoEnabled\(\) && isStreamingSport\(SPORT\);[\s\S]*useMatchStream\(enabled \? matchId : undefined/,
      'components/streaming/publisher/SportGoLiveRoute.tsx': /const available = isLiveVideoEnabled\(\) && isStreamingSport\(sport\)/,
      'components/sports/scoring/SportCloudLiveScoreScreen.tsx': /const canGoLive = isLiveVideoEnabled\(\) && mode !== 'view'/,
      'components/sports/platform/SportCloudMatchFeedScreen.tsx': /const videoSport = isLiveVideoEnabled\(\) &&/,
      'components/sports/scoring/SportMatchesScreen.tsx': /const videoSport = isLiveVideoEnabled\(\) &&/,
      'lib/streaming/useMatchStream.ts': /const enabled = isLiveVideoEnabled\(\) && Boolean\(matchId\);[\s\S]*const enabled = isLiveVideoEnabled\(\);/,
      'lib/streaming/useRacquetScoreSnapshot.ts': /const enabled = isLiveVideoEnabled\(\) && isStreamingSport\(sport\)/,
    };
    for (const [path, gate] of Object.entries(gated)) expect(read(path), path).toMatch(gate);
  });

  it('keeps the streaming sports and the sport list the same in the app, the functions and the migration', () => {
    expect([...SERVER_STREAMING_SPORTS]).toEqual([...STREAMING_SPORTS]);
    const migration = readFileSync(resolve(__dirname, '../../../supabase/migrations/20261216090000_streaming_racquet_sports.sql'), 'utf8');
    const dbSports = /sport in \(([^)]*)\)/.exec(migration)![1].split(',').map(value => value.trim().replace(/'/g, ''));
    expect(dbSports).toEqual([...SERVER_STREAM_SPORTS]);
    expect(dbSports.map(sport => sport.toLowerCase().replace(/_/g, '-')).map(streamSportFromSportId)).toEqual(dbSports);
  });
});
