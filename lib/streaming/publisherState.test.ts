import { describe, expect, it } from 'vitest';

import {
  PUBLISHER_TIMING,
  createPublisherState,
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
});

function STREAM_GRACE_SECONDS(): number {
  return grace / 1_000;
}
