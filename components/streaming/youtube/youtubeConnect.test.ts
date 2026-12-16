import { describe, expect, it } from 'vitest';

import {
  parseConnectNonce,
  returnFromUrl,
  CONNECT_CONSENT,
  YOUTUBE_APP_RETURN_URL,
  connectResultMessage,
  connectionState,
  connectionSummary,
  parseConnectResult,
  resultFromReturnUrl,
} from './youtubeConnect';

describe('connect result', () => {
  it('accepts only connected and error', () => {
    expect(parseConnectResult('connected')).toBe('connected');
    expect(parseConnectResult(['error', 'connected'])).toBe('error');
    for (const value of [undefined, null, '', 'ok', 'CONNECTED', '<script>']) expect(parseConnectResult(value)).toBeUndefined();
  });

  it('reads the status from our return link only', () => {
    expect(resultFromReturnUrl(`${YOUTUBE_APP_RETURN_URL}?status=connected`)).toBe('connected');
    expect(resultFromReturnUrl(`${YOUTUBE_APP_RETURN_URL}/?foo=1&status=error`)).toBe('error');
    expect(resultFromReturnUrl(`${YOUTUBE_APP_RETURN_URL}?status=weird`)).toBeUndefined();
    expect(resultFromReturnUrl('https://evil.test/youtube-connected?status=connected')).toBeUndefined();
    expect(resultFromReturnUrl(undefined)).toBeUndefined();
  });

  it('has a message for each result', () => {
    expect(connectResultMessage('connected')).toMatch(/connected/);
    expect(connectResultMessage('error')).toMatch(/not connected/);
    expect(connectResultMessage(undefined)).toBeUndefined();
  });
});

describe('connection state', () => {
  it('classifies every readiness combination', () => {
    expect(connectionState(undefined)).toBe('NOT_CONNECTED');
    expect(connectionState({ status: 'NOT_CONNECTED' })).toBe('NOT_CONNECTED');
    expect(connectionState({ status: 'NEEDS_RECONNECT', liveReady: true, embedReady: true })).toBe('NEEDS_RECONNECT');
    expect(connectionState({ status: 'CONNECTED', liveReady: true, embedReady: true, liveBlocked: false })).toBe('READY');
    expect(connectionState({ status: 'CONNECTED', liveReady: true, embedReady: false })).toBe('EMBED_NOT_READY');
    expect(connectionState({ status: 'CONNECTED', liveReady: false, embedReady: false })).toBe('LIVE_NOT_ENABLED');
    expect(connectionState({ status: 'CONNECTED' })).toBe('LIVE_NOT_ENABLED');
  });

  it('puts blocked above everything else, even a stale connection', () => {
    expect(connectionState({ status: 'CONNECTED', liveReady: true, embedReady: true, liveBlocked: true })).toBe('BLOCKED');
    expect(connectionState({ status: 'NEEDS_RECONNECT', liveBlocked: true })).toBe('BLOCKED');
  });

  it('explains how to enable advanced features when embedding is not allowed', () => {
    const summary = connectionSummary({ status: 'CONNECTED', channelTitle: 'Club TV', liveReady: true, embedReady: false });
    expect(summary.title).toContain('Club TV');
    expect(summary.steps.join(' ')).toMatch(/Feature eligibility/);
    expect(summary.steps.join(' ')).toMatch(/advanced features/);
    expect(summary.helpUrl).toMatch(/^https:\/\/support\.google\.com\//);
  });

  it('never suggests the SportStage channel when blocked', () => {
    const summary = connectionSummary({ status: 'CONNECTED', liveBlocked: true });
    expect(summary.detail).toMatch(/cannot stream to YouTube/);
    expect(summary.detail).toMatch(/including on the SportStage channel/);
    expect(summary.detail).toMatch(/members only/);
  });

  it('says where streams go when not ready', () => {
    for (const connection of [undefined, { status: 'NEEDS_RECONNECT' as const }, { status: 'CONNECTED' as const, liveReady: false }]) {
      expect(connectionSummary(connection).detail).toMatch(/SportStage YouTube channel/);
    }
  });
});

describe('consent wording', () => {
  it('names every action taken on the channel', () => {
    expect(CONNECT_CONSENT).toMatch(/test broadcast/);
    expect(CONNECT_CONSENT).toMatch(/create a public live broadcast/);
    expect(CONNECT_CONSENT).toMatch(/end those broadcasts/);
  });
});

describe('callback results (lead integration)', () => {
  it('reads every status the OAuth callback sends and nothing else', () => {
    for (const status of ['connected', 'embed_not_ready', 'not_live_enabled', 'blocked', 'check_failed', 'cancelled', 'missing_scope', 'no_channel', 'error']) {
      expect(parseConnectResult(status)).toBe(status);
      expect(connectResultMessage(parseConnectResult(status))).toBeTruthy();
    }
    expect(parseConnectResult('token=abc')).toBeUndefined();
  });
});

describe('return link nonce (lead integration, CSRF fix)', () => {
  it('reads status and a well-formed nonce only', () => {
    expect(returnFromUrl('sportstage://youtube-connected?status=connected&nonce=abcdefghijklmnop1234'))
      .toEqual({ result: 'connected', nonce: 'abcdefghijklmnop1234' });
    expect(returnFromUrl('sportstage://youtube-connected?status=connected&nonce=short').nonce).toBeUndefined();
    expect(parseConnectNonce('abc<script>defghijklmnop')).toBeUndefined();
    expect(returnFromUrl('https://evil.test/?nonce=abcdefghijklmnop1234')).toEqual({});
  });
});
