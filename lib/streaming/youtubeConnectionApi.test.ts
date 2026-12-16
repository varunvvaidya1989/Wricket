import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();
const rpc = vi.fn();
vi.mock('@/lib/supabase/client', () => ({ getSupabaseClient: () => ({ functions: { invoke }, rpc }) }));

import { StreamApiError } from './streamApi';
import { isGoogleConsentUrl, mapYouTubeConnection, youtubeConnectionApi } from './youtubeConnectionApi';

const httpError = (body: unknown, status = 400) => ({ context: new Response(JSON.stringify(body), { status }) });

beforeEach(() => {
  invoke.mockReset();
  rpc.mockReset();
});

describe('mapYouTubeConnection', () => {
  it('reads camelCase function answers', () => {
    expect(mapYouTubeConnection({
      status: 'CONNECTED', channelId: 'UC1', channelTitle: 'Club TV', liveReady: true, embedReady: false, liveBlocked: false, connectedAt: '2026-12-15T10:00:00Z',
    })).toEqual({ status: 'CONNECTED', channelId: 'UC1', channelTitle: 'Club TV', liveReady: true, embedReady: false, liveBlocked: false, connectedAt: '2026-12-15T10:00:00Z' });
  });

  it('reads snake_case RPC rows, including a one-row array', () => {
    expect(mapYouTubeConnection([{ status: 'NEEDS_RECONNECT', channel_title: 'Club TV', live_ready: true, embed_ready: true, live_blocked: false }]))
      .toEqual({ status: 'NEEDS_RECONNECT', channelTitle: 'Club TV', liveReady: true, embedReady: true, liveBlocked: false });
  });

  it('treats null, empty and unknown answers as not connected', () => {
    for (const value of [null, undefined, [], {}, 'x', { status: 'WHAT' }, { status: 'NOT_CONNECTED', channelTitle: 'old' }]) {
      expect(mapYouTubeConnection(value)).toEqual({ status: 'NOT_CONNECTED' });
    }
  });

  it('never carries token-like fields through', () => {
    const mapped = mapYouTubeConnection({ status: 'CONNECTED', refresh_token: 'secret', accessToken: 'secret' });
    expect(JSON.stringify(mapped)).not.toContain('secret');
  });
});

describe('isGoogleConsentUrl', () => {
  it('accepts only https://accounts.google.com', () => {
    expect(isGoogleConsentUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=x')).toBe(true);
    for (const url of ['http://accounts.google.com/o', 'https://accounts.google.com.evil.test/o', 'https://evil.test/?accounts.google.com', 'https://user:pw@accounts.google.com/', 'javascript:alert(1)', '', undefined, 42]) {
      expect(isGoogleConsentUrl(url)).toBe(false);
    }
  });
});

describe('youtubeConnectionApi', () => {
  it('sends the action in the body and returns the consent URL', async () => {
    invoke.mockResolvedValue({ data: { url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s' }, error: null });
    await expect(youtubeConnectionApi.start()).resolves.toEqual({ url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s' });
    expect(invoke).toHaveBeenCalledWith('youtube-connect', { body: { returnTo: 'native', action: 'start' } });
  });

  it('refuses a consent URL that is not Google', async () => {
    invoke.mockResolvedValue({ data: { url: 'https://evil.test/' }, error: null });
    await expect(youtubeConnectionApi.start()).rejects.toBeInstanceOf(StreamApiError);
  });

  it.each(['status', 'refresh', 'disconnect'] as const)('%s maps the connection', async action => {
    invoke.mockResolvedValue({ data: { status: 'CONNECTED', channelTitle: 'Club TV', liveReady: true }, error: null });
    await expect(youtubeConnectionApi[action]()).resolves.toMatchObject({ status: 'CONNECTED', channelTitle: 'Club TV' });
    expect(invoke).toHaveBeenCalledWith('youtube-connect', { body: { action } });
  });

  it('surfaces the server message and code', async () => {
    invoke.mockResolvedValue({ data: null, error: httpError({ error: 'Sign in first.', code: 'UNAUTHENTICATED' }, 401) });
    const failure = await youtubeConnectionApi.status().catch(error => error);
    expect(failure).toBeInstanceOf(StreamApiError);
    expect(failure.message).toBe('Sign in first.');
    expect(failure.code).toBe('UNAUTHENTICATED');
  });

  it('falls back to a generic message', async () => {
    invoke.mockResolvedValue({ data: null, error: new Error('network') });
    await expect(youtubeConnectionApi.refresh()).rejects.toMatchObject({ code: 'UNKNOWN', message: expect.stringContaining('YouTube') });
  });

  it('reads the RPC', async () => {
    rpc.mockResolvedValue({ data: [{ status: 'CONNECTED', channel_title: 'Club TV', live_ready: true, embed_ready: true, live_blocked: false }], error: null });
    await expect(youtubeConnectionApi.getMine()).resolves.toMatchObject({ status: 'CONNECTED', channelTitle: 'Club TV', embedReady: true });
    expect(rpc).toHaveBeenCalledWith('get_my_youtube_connection');
    rpc.mockResolvedValue({ data: null, error: null });
    await expect(youtubeConnectionApi.getMine()).resolves.toEqual({ status: 'NOT_CONNECTED' });
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });
    await expect(youtubeConnectionApi.getMine()).rejects.toBeInstanceOf(StreamApiError);
  });
});

describe('availability flags (lead integration)', () => {
  it('keeps the server switches for connected and not-connected answers', () => {
    expect(mapYouTubeConnection({ status: 'NOT_CONNECTED', serviceAvailable: true, fallbackAvailable: false }))
      .toEqual({ status: 'NOT_CONNECTED', serviceAvailable: true, fallbackAvailable: false });
    expect(mapYouTubeConnection({ status: 'CONNECTED', channelTitle: 'Club TV', serviceAvailable: false }))
      .toMatchObject({ status: 'CONNECTED', channelTitle: 'Club TV', serviceAvailable: false });
    expect(mapYouTubeConnection(null)).toEqual({ status: 'NOT_CONNECTED' });
  });
});

describe('complete (lead integration, CSRF fix)', () => {
  it('sends the nonce with the complete action', async () => {
    invoke.mockResolvedValue({ data: { status: 'CONNECTED', channelTitle: 'Club TV', serviceAvailable: true }, error: null });
    await expect(youtubeConnectionApi.complete('abcdefghijklmnop1234')).resolves.toMatchObject({ status: 'CONNECTED', serviceAvailable: true });
    expect(invoke).toHaveBeenCalledWith('youtube-connect', { body: { nonce: 'abcdefghijklmnop1234', action: 'complete' } });
  });
});
