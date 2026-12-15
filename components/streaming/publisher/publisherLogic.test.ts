import { describe, expect, it } from 'vitest';

import type { AllowanceStatus } from '@/lib/streaming/publisherState';

import {
  RATE_LIMITED_MESSAGE,
  allowanceLabel,
  allowanceWarning,
  budgetExceededMessage,
  describeStreamFailure,
  endedCopy,
  failureTitle,
  formatResetDate,
  nextAllowanceReset,
  defaultVisibility,
  formatBitrate,
  formatClock,
  isCloudMatchId,
  joinIngestUrl,
  mapConnectionEvent,
  mapThermal,
  visibilityOptions,
  type NativeConnectionEvent,
} from './publisherLogic';

describe('ingest URL', () => {
  it('joins the RTMPS URL and key with exactly one slash', () => {
    expect(joinIngestUrl('rtmps://live.cloudflare.com:443/live/', 'abc123')).toBe('rtmps://live.cloudflare.com:443/live/abc123');
    expect(joinIngestUrl('rtmps://live.cloudflare.com:443/live', '/abc123')).toBe('rtmps://live.cloudflare.com:443/live/abc123');
    expect(joinIngestUrl(' rtmps://host/live// ', ' key ')).toBe('rtmps://host/live/key');
  });

  it('refuses plain RTMP and missing keys', () => {
    expect(() => joinIngestUrl('rtmp://host/live/', 'key')).toThrow('RTMPS');
    expect(() => joinIngestUrl('https://host/live/', 'key')).toThrow('RTMPS');
    expect(() => joinIngestUrl('rtmps://host/live/', '  ')).toThrow('missing');
  });
});

describe('native connection events', () => {
  it('maps every native event and never forwards the native message', () => {
    const all: NativeConnectionEvent[] = ['connectionStarted', 'connectionSuccess', 'connectionFailed', 'disconnect', 'reconnecting', 'authError', 'authSuccess'];
    expect(all.map(mapConnectionEvent)).toEqual([
      null,
      { type: 'connected' },
      { type: 'disconnected', willRetry: false },
      { type: 'disconnected', willRetry: false },
      { type: 'disconnected', willRetry: true },
      { type: 'error', code: 'AUTH', message: expect.any(String) },
      null,
    ]);
  });

  it('maps thermal status to heat levels', () => {
    expect(mapThermal('none')).toBe('NORMAL');
    expect(mapThermal('light')).toBe('NORMAL');
    expect(mapThermal('moderate')).toBe('WARM');
    expect(mapThermal('severe')).toBe('HOT');
    expect(mapThermal('shutdown')).toBe('HOT');
  });
});

describe('who can watch', () => {
  it('defaults to tournament members for tournament matches, else public', () => {
    expect(defaultVisibility('7b0c5c9e-1d2f-4a51-9a3b-0f1e2d3c4b5a')).toBe('TOURNAMENT');
    expect(defaultVisibility(null)).toBe('PUBLIC');
    expect(defaultVisibility(undefined)).toBe('PUBLIC');
  });

  it('offers tournament visibility only for tournament matches', () => {
    expect(visibilityOptions(true).map(option => option.value)).toEqual(['TOURNAMENT', 'FOLLOWERS', 'PUBLIC']);
    expect(visibilityOptions(false).map(option => option.value)).toEqual(['FOLLOWERS', 'PUBLIC']);
  });
});

describe('formatting and ids', () => {
  it('recognises cloud match ids only', () => {
    expect(isCloudMatchId('7b0c5c9e-1d2f-4a51-9a3b-0f1e2d3c4b5a')).toBe(true);
    expect(isCloudMatchId('local-match-1')).toBe(false);
    expect(isCloudMatchId(undefined)).toBe(false);
  });

  it('formats the live timer', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(42)).toBe('0:42');
    expect(formatClock(725)).toBe('12:05');
    expect(formatClock(3_729)).toBe('1:02:09');
    expect(formatClock(-5)).toBe('0:00');
  });

  it('formats bitrate', () => {
    expect(formatBitrate(undefined)).toBe('—');
    expect(formatBitrate(850_000)).toBe('850 kbps');
    expect(formatBitrate(2_500_000)).toBe('2.5 Mbps');
  });
});

describe('spend control copy', () => {
  const now = Date.UTC(2026, 11, 14, 10);
  const status = (over: Partial<AllowanceStatus>): AllowanceStatus => ({
    minutesLeft: 42, low: false, exhausted: false, graceMinutesLeft: 5, periodEndsAt: '2027-01-01T00:00:00Z', ...over,
  });

  it('resets at the start of the next UTC month, also across the year end', () => {
    expect(nextAllowanceReset(now).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(nextAllowanceReset(Date.UTC(2027, 0, 31, 23, 59)).toISOString()).toBe('2027-02-01T00:00:00.000Z');
  });

  it('formats the reset date from periodEndsAt, falling back to the next month', () => {
    expect(formatResetDate('2027-03-01T00:00:00Z', now)).toBe('1 March');
    expect(formatResetDate(undefined, now)).toBe('1 January');
    expect(formatResetDate('not a date', now)).toBe('1 January');
  });

  it('maps spend-control refusals to their own reason and friendly copy', () => {
    expect(describeStreamFailure('MINUTES_BUDGET_EXCEEDED', 'raw', undefined, now)).toEqual({
      error: 'This account has used its streaming minutes for this month. They reset on 1 January.',
      reason: 'MINUTES_BUDGET_EXCEEDED',
    });
    expect(budgetExceededMessage('2027-02-01T00:00:00Z', now)).toContain('reset on 1 February');
    expect(describeStreamFailure('RATE_LIMITED', 'raw', undefined, now)).toEqual({ error: RATE_LIMITED_MESSAGE, reason: 'RATE_LIMITED' });
    expect(RATE_LIMITED_MESSAGE).toBe('Too many streams started in the last hour. Try again later.');
  });

  it('keeps other errors as they were', () => {
    expect(describeStreamFailure('FORBIDDEN', 'You cannot stream this match.', undefined, now)).toEqual({ error: 'You cannot stream this match.' });
    expect(describeStreamFailure(undefined, undefined, undefined, now)).toEqual({ error: 'Live video is unavailable. Please try again.' });
  });

  it('titles the failure card', () => {
    expect(failureTitle('MINUTES_BUDGET_EXCEEDED', false)).toBe('NO STREAMING MINUTES LEFT');
    expect(failureTitle('RATE_LIMITED', false)).toBe('TRY AGAIN LATER');
    expect(failureTitle('ERROR', true)).toBe('STREAM STOPPED');
    expect(failureTitle('CONNECT_FAILED', false)).toBe('COULD NOT START');
  });

  it('labels the remaining minutes and warns only when low', () => {
    expect(allowanceLabel(status({}))).toBe('42 min left this month');
    expect(allowanceWarning(undefined)).toBeUndefined();
    expect(allowanceWarning(status({}))).toBeUndefined();
    expect(allowanceWarning(status({ minutesLeft: 12, low: true }))).toBe('Only 12 min of streaming left this month.');
    expect(allowanceWarning(status({ minutesLeft: 0, low: true, exhausted: true, graceMinutesLeft: 3 }))).toBe("This month's streaming minutes are used up. The stream stops in about 3 min.");
    expect(allowanceWarning(status({ minutesLeft: 0, low: true, exhausted: true, graceMinutesLeft: 0 }))).toBe("This month's streaming minutes are used up. The stream will stop shortly.");
  });

  it('explains how the stream ended', () => {
    expect(endedCopy('USER', undefined, now)).toEqual({ overline: 'STREAM ENDED' });
    expect(endedCopy('MAX_DURATION', undefined, now)).toEqual({ overline: 'TIME LIMIT REACHED' });
    expect(endedCopy('ALLOWANCE_EXHAUSTED', '2027-01-01T00:00:00Z', now).detail).toContain('They reset on 1 January.');
    expect(endedCopy('ADMIN_ENDED', undefined, now)).toMatchObject({ overline: 'STOPPED BY SPORTSTAGE' });
    expect(endedCopy('ORGANISER_ENDED', undefined, now)).toMatchObject({ overline: 'ENDED BY THE ORGANISER' });
    expect(endedCopy('SERVER_ENDED', undefined, now).detail).toContain('time limit');
  });
});
