import { describe, expect, it } from 'vitest';

import {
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
