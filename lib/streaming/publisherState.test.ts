import { describe, expect, it } from 'vitest';

import { STREAM_LIMITS, type StreamUsage } from './contract';
import {
  PUBLISHER_TIMING,
  allowanceStatus,
  canRetry,
  createPublisherState,
  followsServerRow,
  isServerEnded,
  remainingMinutesNow,
  serverEndReason,
  isStreamActive,
  liveElapsedSeconds,
  needsProductionMode,
  publisherReducer,
  reconnectDelayMs,
  reconnectSecondsLeft,
  shouldAttemptReconnect,
  type PublisherAction,
  type PublisherState,
} from './publisherState';

const run = (actions: PublisherAction[], start: PublisherState = createPublisherState()) => actions.reduce(publisherReducer, start);
const toReady: PublisherAction[] = [{ type: 'CHECK' }, { type: 'CHECK_PASSED' }];
const toLive: PublisherAction[] = [...toReady, { type: 'GO_LIVE', at: 0 }, { type: 'CONNECTED', at: 1_000 }];
const grace = PUBLISHER_TIMING.reconnectGraceMs;

describe('publisher state machine: happy path', () => {
  it('walks IDLE → CHECKING → READY → CONNECTING → LIVE → ENDING → ENDED', () => {
    const phases: string[] = [];
    let state = createPublisherState();
    for (const action of [...toLive, { type: 'END', at: 60_000 }, { type: 'STOPPED', at: 61_000 }] as PublisherAction[]) {
      state = publisherReducer(state, action);
      phases.push(state.phase);
    }
    expect(phases).toEqual(['CHECKING', 'READY', 'CONNECTING', 'LIVE', 'ENDING', 'ENDED']);
    expect(state.endReason).toBe('USER');
    expect(liveElapsedSeconds(state, 999_999)).toBe(60);
  });

  it('ignores actions that do not apply to the current phase', () => {
    const idle = createPublisherState();
    expect(publisherReducer(idle, { type: 'GO_LIVE', at: 0 })).toBe(idle);
    expect(publisherReducer(idle, { type: 'CONNECTED', at: 0 })).toBe(idle);
    expect(publisherReducer(idle, { type: 'END', at: 0 })).toBe(idle);
    expect(publisherReducer(idle, { type: 'CHECK_PASSED' })).toBe(idle);
  });

  it('fails the pre-live check with a message and can be retried', () => {
    const failed = run([{ type: 'CHECK' }, { type: 'CHECK_FAILED', error: 'Camera permission is off.' }]);
    expect(failed.phase).toBe('FAILED');
    expect(failed.error).toBe('Camera permission is off.');
    expect(run([{ type: 'RESET' }], failed).phase).toBe('IDLE');
  });

  it('lets the streamer pick a profile only before going live', () => {
    const ready = run([...toReady, { type: 'SELECT_PROFILE', profileId: 'DATA_SAVER' }]);
    expect(ready.profileId).toBe('DATA_SAVER');
    const live = run([...toLive, { type: 'SELECT_PROFILE', profileId: 'STANDARD' }], createPublisherState('EMERGENCY'));
    expect(live.profileId).toBe('EMERGENCY');
  });

  it('reports production mode (landscape, keep awake) from READY until ENDING', () => {
    expect(needsProductionMode(createPublisherState())).toBe(false);
    expect(needsProductionMode(run(toReady))).toBe(true);
    expect(needsProductionMode(run(toLive))).toBe(true);
    expect(needsProductionMode(run([...toLive, { type: 'END', at: 2_000 }, { type: 'STOPPED', at: 3_000 }]))).toBe(false);
  });
});

describe('publisher state machine: first connection', () => {
  it('fails when the first connection is refused and the library will not retry', () => {
    const state = run([...toReady, { type: 'GO_LIVE', at: 0 }, { type: 'CONNECTION_LOST', at: 500, willRetry: false }]);
    expect(state.phase).toBe('FAILED');
    expect(state.endReason).toBe('CONNECT_FAILED');
  });

  it('keeps waiting while the library retries, then times out', () => {
    const connecting = run([...toReady, { type: 'GO_LIVE', at: 0 }, { type: 'CONNECTION_LOST', at: 500, willRetry: true }]);
    expect(connecting.phase).toBe('CONNECTING');
    expect(run([{ type: 'TICK', at: PUBLISHER_TIMING.connectTimeoutMs - 1 }], connecting).phase).toBe('CONNECTING');
    const timedOut = run([{ type: 'TICK', at: PUBLISHER_TIMING.connectTimeoutMs }], connecting);
    expect(timedOut.phase).toBe('FAILED');
    expect(timedOut.endReason).toBe('CONNECT_FAILED');
  });

  it('can end a stream that is still connecting', () => {
    expect(run([...toReady, { type: 'GO_LIVE', at: 0 }, { type: 'END', at: 10 }]).phase).toBe('ENDING');
  });
});

describe('publisher state machine: reconnects', () => {
  it('goes LIVE → RECONNECTING → LIVE and keeps the original start time', () => {
    const state = run([...toLive, { type: 'CONNECTION_LOST', at: 10_000, willRetry: true }]);
    expect(state.phase).toBe('RECONNECTING');
    expect(isStreamActive(state)).toBe(true);
    const back = run([{ type: 'CONNECTED', at: 15_000 }], state);
    expect(back.phase).toBe('LIVE');
    expect(back.liveSince).toBe(1_000);
    expect(back.reconnectingSince).toBeUndefined();
  });

  it('does not schedule app retries while the library is retrying itself', () => {
    const state = run([...toLive, { type: 'CONNECTION_LOST', at: 10_000, willRetry: true }]);
    expect(shouldAttemptReconnect(state, 30_000)).toBe(false);
  });

  it('backs off between app-driven retries once the library gives up', () => {
    let state = run([...toLive, { type: 'CONNECTION_LOST', at: 10_000, willRetry: false }]);
    expect(shouldAttemptReconnect(state, 10_000 + reconnectDelayMs(0) - 1)).toBe(false);
    expect(shouldAttemptReconnect(state, 10_000 + reconnectDelayMs(0))).toBe(true);

    state = run([{ type: 'RECONNECT_ATTEMPTED', at: 11_000 }], state);
    expect(state.reconnectAttempts).toBe(1);
    expect(shouldAttemptReconnect(state, 11_000)).toBe(false);

    state = run([{ type: 'CONNECTION_LOST', at: 12_000, willRetry: false }], state);
    expect(state.nextReconnectAt).toBe(12_000 + reconnectDelayMs(1));
    expect(state.reconnectingSince).toBe(10_000);
  });

  it('uses capped exponential backoff', () => {
    expect([0, 1, 2, 3, 4, 5, 10].map(reconnectDelayMs)).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000]);
  });

  it('stops after the reconnect grace period and never retries after that', () => {
    const lost = run([...toLive, { type: 'CONNECTION_LOST', at: 10_000, willRetry: false }]);
    expect(reconnectSecondsLeft(lost, 10_000)).toBe(STREAM_GRACE_SECONDS());
    expect(run([{ type: 'TICK', at: 10_000 + grace - 1 }], lost).phase).toBe('RECONNECTING');
    expect(shouldAttemptReconnect(lost, 10_000 + grace)).toBe(false);

    const expired = run([{ type: 'TICK', at: 10_000 + grace }], lost);
    expect(expired.phase).toBe('FAILED');
    expect(expired.endReason).toBe('RECONNECT_EXPIRED');
    expect(shouldAttemptReconnect(expired, 10_000 + grace + 5_000)).toBe(false);
    expect(run([{ type: 'CONNECTED', at: 10_000 + grace + 1 }], expired).phase).toBe('FAILED');
  });

  it('measures the grace period from the first loss, not from later retries', () => {
    const state = run([
      ...toLive,
      { type: 'CONNECTION_LOST', at: 10_000, willRetry: true },
      { type: 'CONNECTION_LOST', at: 40_000, willRetry: false },
      { type: 'TICK', at: 10_000 + grace },
    ]);
    expect(state.phase).toBe('FAILED');
  });
});

describe('publisher state machine: ending is final', () => {
  const ended = run([...toLive, { type: 'END', at: 5_000 }]);

  it('ignores late connection events after the user ends the stream', () => {
    expect(ended.stopRequested).toBe(true);
    for (const action of [
      { type: 'CONNECTED', at: 6_000 },
      { type: 'CONNECTION_LOST', at: 6_000, willRetry: false },
      { type: 'RECONNECT_ATTEMPTED', at: 6_000 },
      { type: 'GO_LIVE', at: 6_000 },
    ] as PublisherAction[]) {
      expect(publisherReducer(ended, action).phase).toBe('ENDING');
    }
    expect(shouldAttemptReconnect(ended, 60_000)).toBe(false);
  });

  it('cannot be restarted or reset once ENDED', () => {
    const done = run([{ type: 'STOPPED', at: 6_000 }], ended);
    expect(done.phase).toBe('ENDED');
    for (const action of [
      { type: 'RESET' },
      { type: 'CHECK' },
      { type: 'GO_LIVE', at: 7_000 },
      { type: 'CONNECTED', at: 7_000 },
      { type: 'FAIL', error: 'x', at: 7_000 },
    ] as PublisherAction[]) {
      expect(publisherReducer(done, action)).toBe(done);
    }
  });

  it('ending while reconnecting cancels the pending retry', () => {
    const state = run([...toLive, { type: 'CONNECTION_LOST', at: 10_000, willRetry: false }, { type: 'END', at: 10_500 }]);
    expect(state.phase).toBe('ENDING');
    expect(state.retryPending).toBe(false);
    expect(shouldAttemptReconnect(state, 20_000)).toBe(false);
  });

  it('an error while ending still finishes as ENDED', () => {
    expect(run([{ type: 'FAIL', error: 'end call failed', at: 6_000 }], ended).phase).toBe('ENDED');
  });

  it('ends automatically at the maximum duration and does not restart', () => {
    const limit = run([{ type: 'TICK', at: 1_000 + PUBLISHER_TIMING.maxDurationMs }], run(toLive));
    expect(limit.phase).toBe('ENDING');
    expect(limit.endReason).toBe('MAX_DURATION');
    expect(run([{ type: 'CONNECTED', at: 1_000 + PUBLISHER_TIMING.maxDurationMs + 1 }], limit).phase).toBe('ENDING');
  });
});

describe('publisher state machine: failures and profile changes', () => {
  it('fails on a publisher error while live and allows a fresh retry', () => {
    const failed = run([...toLive, { type: 'FAIL', error: 'The stream key was rejected.', at: 3_000 }]);
    expect(failed.phase).toBe('FAILED');
    expect(failed.error).toBe('The stream key was rejected.');
    const reset = run([{ type: 'RESET' }], failed);
    expect(reset).toEqual(createPublisherState('STANDARD'));
  });

  it('records automatic step-downs while live', () => {
    expect(run([...toLive, { type: 'PROFILE_CHANGED', profileId: 'DATA_SAVER' }]).profileId).toBe('DATA_SAVER');
    expect(run([{ type: 'PROFILE_CHANGED', profileId: 'DATA_SAVER' }]).profileId).toBe('STANDARD');
  });

  it('keeps Smooth 60 fps as the streamer choice before going live', () => {
    const ready = run([...toReady, { type: 'SELECT_PROFILE', profileId: 'SMOOTH_60' }]);
    expect(ready.profileId).toBe('SMOOTH_60');
    const live = run([{ type: 'GO_LIVE', at: 0 }, { type: 'CONNECTED', at: 1_000 }], ready);
    expect(live.phase).toBe('LIVE');
    expect(live.profileId).toBe('SMOOTH_60');
    // Retrying after a failure keeps the streamer's choice.
    const retried = run([{ type: 'FAIL', error: 'x', at: 2_000 }, { type: 'RESET' }], live);
    expect(retried.profileId).toBe('SMOOTH_60');
  });

  it('records the step-down from Smooth 60 fps to Standard', () => {
    const live = run(toLive, createPublisherState('SMOOTH_60'));
    expect(run([{ type: 'PROFILE_CHANGED', profileId: 'STANDARD' }], live).profileId).toBe('STANDARD');
  });

  it('never switches to Smooth 60 fps automatically', () => {
    const live = run(toLive);
    expect(run([{ type: 'PROFILE_CHANGED', profileId: 'SMOOTH_60' }], live).profileId).toBe('STANDARD');
    const reconnecting = run([{ type: 'CONNECTION_LOST', at: 2_000, willRetry: true }, { type: 'PROFILE_CHANGED', profileId: 'SMOOTH_60' }], live);
    expect(reconnecting.profileId).toBe('STANDARD');
  });

  it('does not let the streamer change profile once on air', () => {
    expect(run([...toLive, { type: 'SELECT_PROFILE', profileId: 'SMOOTH_60' }]).profileId).toBe('STANDARD');
  });
});

function STREAM_GRACE_SECONDS(): number {
  return grace / 1_000;
}

const MIN = 60_000;
const usage = (remainingMinutes: number): StreamUsage => ({
  allowanceMinutes: 600, usedMinutes: 600 - remainingMinutes, remainingMinutes, periodEndsAt: '2027-01-01T00:00:00Z',
});
// Created at 500 ms (while CONNECTING), live from 1 s.
const toLiveWithUsage = (remaining: number): PublisherAction[] => [
  ...toReady, { type: 'GO_LIVE', at: 0 }, { type: 'USAGE', usage: usage(remaining), at: 500 }, { type: 'CONNECTED', at: 1_000 },
];

describe('spend controls: minutes allowance', () => {
  it('stores the create response allowance while connecting and counts it down from going live', () => {
    const live = run(toLiveWithUsage(42));
    expect(live.usage).toEqual({ remainingMinutes: 42, periodEndsAt: '2027-01-01T00:00:00Z', receivedAt: 500 });
    expect(remainingMinutesNow(live, 1_000)).toBe(42);
    expect(allowanceStatus(live, 1_000 + 10 * MIN)).toMatchObject({ minutesLeft: 32, low: false, exhausted: false });
    expect(allowanceStatus(live, 1_000 + 10 * MIN + 1)?.minutesLeft).toBe(31);
  });

  it('keeps counting through reconnects (the server bills from first live)', () => {
    const reconnecting = run([...toLiveWithUsage(20), { type: 'CONNECTION_LOST', at: 2 * MIN, willRetry: true }]);
    expect(allowanceStatus(reconnecting, 1_000 + 3 * MIN)?.minutesLeft).toBe(17);
  });

  it('does not count down before going live, or after the end', () => {
    const connecting = run([...toReady, { type: 'GO_LIVE', at: 0 }, { type: 'USAGE', usage: usage(30), at: 500 }]);
    expect(remainingMinutesNow(connecting, 10 * MIN)).toBe(30);
    const ended = run([...toLiveWithUsage(30), { type: 'END', at: 1_000 + 5 * MIN }, { type: 'STOPPED', at: 1_000 + 5 * MIN }]);
    expect(allowanceStatus(ended, 1_000 + 60 * MIN)?.minutesLeft).toBe(25);
  });

  it('warns at the low balance threshold, then counts down the grace once spent', () => {
    const low = STREAM_LIMITS.lowBalanceWarningMinutes;
    const live = run(toLiveWithUsage(low + 1));
    expect(allowanceStatus(live, 1_000)?.low).toBe(false);
    expect(allowanceStatus(live, 1_000 + MIN)).toMatchObject({ minutesLeft: low, low: true, exhausted: false });
    const spent = allowanceStatus(live, 1_000 + (low + 1) * MIN);
    expect(spent).toMatchObject({ minutesLeft: 0, low: true, exhausted: true, graceMinutesLeft: STREAM_LIMITS.budgetGraceMinutes });
    expect(allowanceStatus(live, 1_000 + (low + 1 + STREAM_LIMITS.budgetGraceMinutes + 2) * MIN)?.graceMinutesLeft).toBe(0);
  });

  it('has no allowance until stream-create answered, and ignores usage outside an active stream', () => {
    expect(allowanceStatus(run(toLive), 5_000)).toBeUndefined();
    const ready = run(toReady);
    expect(publisherReducer(ready, { type: 'USAGE', usage: usage(10), at: 0 })).toBe(ready);
  });
});

describe('spend controls: refusals from stream-create / stream-credentials', () => {
  const connecting = run([...toReady, { type: 'GO_LIVE', at: 0 }]);

  it('fails with MINUTES_BUDGET_EXCEEDED and cannot be retried by hand', () => {
    const failed = publisherReducer(connecting, { type: 'FAIL', error: 'Minutes used.', reason: 'MINUTES_BUDGET_EXCEEDED', at: 100 });
    expect(failed).toMatchObject({ phase: 'FAILED', endReason: 'MINUTES_BUDGET_EXCEEDED', error: 'Minutes used.', retryPending: false });
    expect(canRetry(failed)).toBe(false);
    expect(shouldAttemptReconnect(failed, 999_999)).toBe(false);
    expect(followsServerRow(failed)).toBe(false);
  });

  it('fails with RATE_LIMITED; only a manual retry is possible', () => {
    const failed = publisherReducer(connecting, { type: 'FAIL', error: 'Too many.', reason: 'RATE_LIMITED', at: 100 });
    expect(failed).toMatchObject({ phase: 'FAILED', endReason: 'RATE_LIMITED' });
    expect(canRetry(failed)).toBe(true);
    // Nothing moves on by itself: ticks and late events leave it failed.
    expect(run([{ type: 'TICK', at: 10 * MIN }, { type: 'CONNECTED', at: 10 * MIN }], failed)).toEqual(failed);
  });

  it('plain failures stay retryable and default to ERROR', () => {
    const failed = publisherReducer(connecting, { type: 'FAIL', error: 'Oops.', at: 100 });
    expect(failed.endReason).toBe('ERROR');
    expect(canRetry(failed)).toBe(true);
    expect(canRetry(connecting)).toBe(false);
  });
});

describe('server-ended streams', () => {
  it('recognises only our own stream row once it is ENDED or FAILED', () => {
    expect(isServerEnded({ id: 's1', status: 'ENDED' }, 's1')).toBe(true);
    expect(isServerEnded({ id: 's1', status: 'FAILED' }, 's1')).toBe(true);
    expect(isServerEnded({ id: 's1', status: 'LIVE' }, 's1')).toBe(false);
    expect(isServerEnded({ id: 's1', status: 'RECONNECTING' }, 's1')).toBe(false);
    expect(isServerEnded({ id: 's2', status: 'ENDED' }, 's1')).toBe(false);
    expect(isServerEnded(undefined, 's1')).toBe(false);
  });

  it('follows the row while on air, and not after the streamer ends it', () => {
    expect(followsServerRow(run(toReady))).toBe(false);
    expect(followsServerRow(run([...toReady, { type: 'GO_LIVE', at: 0 }]))).toBe(true);
    expect(followsServerRow(run(toLive))).toBe(true);
    expect(followsServerRow(run([...toLive, { type: 'CONNECTION_LOST', at: 2_000, willRetry: true }]))).toBe(true);
    expect(followsServerRow(run([...toLive, { type: 'END', at: 2_000 }]))).toBe(false);
    expect(followsServerRow(run([...toLive, { type: 'FAIL', error: 'x', at: 2_000 }]))).toBe(true);
  });

  it('stops cleanly from LIVE: ENDING with the reason, then ENDED, never reconnecting', () => {
    const ending = run([...toLive, { type: 'SERVER_ENDED', at: 5_000, reason: 'SERVER_ENDED' }]);
    expect(ending).toMatchObject({ phase: 'ENDING', stopRequested: true, endReason: 'SERVER_ENDED' });
    const ended = run([
      { type: 'CONNECTION_LOST', at: 5_100, willRetry: false },
      { type: 'CONNECTED', at: 5_200 },
      { type: 'STOPPED', at: 5_300 },
    ], ending);
    expect(ended).toMatchObject({ phase: 'ENDED', endReason: 'SERVER_ENDED' });
    expect(shouldAttemptReconnect(ended, 10_000)).toBe(false);
    expect(publisherReducer(ended, { type: 'RESET' })).toBe(ended);
  });

  it('stops a reconnect loop against a closed input and cancels the pending retry', () => {
    const reconnecting = run([...toLive, { type: 'CONNECTION_LOST', at: 2_000, willRetry: false }]);
    expect(shouldAttemptReconnect(reconnecting, 3_000)).toBe(true);
    const ending = publisherReducer(reconnecting, { type: 'SERVER_ENDED', at: 2_500, reason: 'ALLOWANCE_EXHAUSTED' });
    expect(ending).toMatchObject({ phase: 'ENDING', endReason: 'ALLOWANCE_EXHAUSTED', retryPending: false });
    expect(shouldAttemptReconnect(ending, 3_000)).toBe(false);
  });

  it('turns a drop that the server end caused into an explained ENDED summary', () => {
    const failed = run([...toLive, { type: 'FAIL', error: 'The live video server refused this phone.', at: 4_000 }]);
    const ended = publisherReducer(failed, { type: 'SERVER_ENDED', at: 6_000, reason: 'SERVER_ENDED' });
    expect(ended).toMatchObject({ phase: 'ENDED', endReason: 'SERVER_ENDED', endedAt: 4_000, error: undefined, stopRequested: true });
    expect(liveElapsedSeconds(ended, 99_999)).toBe(3);
  });

  it('ignores a server end after the streamer ended it, before going live, or after a refusal', () => {
    const userEnding = run([...toLive, { type: 'END', at: 2_000 }]);
    expect(publisherReducer(userEnding, { type: 'SERVER_ENDED', at: 2_100, reason: 'SERVER_ENDED' })).toBe(userEnding);
    const ready = run(toReady);
    expect(publisherReducer(ready, { type: 'SERVER_ENDED', at: 0, reason: 'SERVER_ENDED' })).toBe(ready);
    const refused = run([...toReady, { type: 'GO_LIVE', at: 0 }, { type: 'FAIL', error: 'x', reason: 'RATE_LIMITED', at: 1 }]);
    expect(publisherReducer(refused, { type: 'SERVER_ENDED', at: 2, reason: 'SERVER_ENDED' })).toBe(refused);
    const neverLive = run([...toReady, { type: 'GO_LIVE', at: 0 }, { type: 'FAIL', error: 'x', at: 1 }]);
    expect(publisherReducer(neverLive, { type: 'SERVER_ENDED', at: 2, reason: 'SERVER_ENDED' })).toBe(neverLive);
  });

  it('blames the allowance only when the local countdown says it is spent', () => {
    const live = run(toLiveWithUsage(10));
    expect(serverEndReason(live, 1_000 + 5 * MIN)).toBe('SERVER_ENDED');
    expect(serverEndReason(live, 1_000 + 9 * MIN)).toBe('ALLOWANCE_EXHAUSTED');
    expect(serverEndReason(live, 1_000 + 16 * MIN)).toBe('ALLOWANCE_EXHAUSTED');
    expect(serverEndReason(run(toLive), 1_000 + 999 * MIN)).toBe('SERVER_ENDED');
  });

  it("prefers the row's endReason over the countdown", () => {
    const plenty = run(toLiveWithUsage(500));
    const spent = run(toLiveWithUsage(1));
    expect(serverEndReason(plenty, 2_000, 'ALLOWANCE')).toBe('ALLOWANCE_EXHAUSTED');
    expect(serverEndReason(spent, 1_000 + 10 * MIN, 'ADMIN')).toBe('ADMIN_ENDED');
    expect(serverEndReason(spent, 1_000 + 10 * MIN, 'USER')).toBe('ORGANISER_ENDED');
    expect(serverEndReason(spent, 1_000 + 10 * MIN, 'EXPIRED')).toBe('SERVER_ENDED');
    expect(serverEndReason(spent, 1_000 + 10 * MIN, 'PROVIDER')).toBe('SERVER_ENDED');
    expect(serverEndReason(spent, 1_000 + 10 * MIN, undefined)).toBe('ALLOWANCE_EXHAUSTED');
  });

  it('ends cleanly when the organiser ends it from another device', () => {
    const ended = run([...toLive, { type: 'SERVER_ENDED', at: 5_000, reason: 'ORGANISER_ENDED' }, { type: 'STOPPED', at: 5_100 }]);
    expect(ended).toMatchObject({ phase: 'ENDED', endReason: 'ORGANISER_ENDED' });
  });
});
