import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();
const query = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn() };
const from = vi.fn(() => query);
vi.mock('@/lib/supabase/client', () => ({ getSupabaseClient: () => ({ functions: { invoke }, from }) }));

import { isLiveVideoEnabled } from './contract';
import { StreamApiError, mapMatchStream, streamApi } from './streamApi';

const httpError = (code: string, status = 503) => ({
  context: new Response(JSON.stringify({ error: 'Stream is still being prepared', code }), { status }),
});

beforeEach(() => invoke.mockReset());

describe('streamApi.credentials', () => {
  it('retries while the provider input is still being prepared', async () => {
    invoke
      .mockResolvedValueOnce({ data: null, error: httpError('PROVIDER_UNAVAILABLE') })
      .mockResolvedValueOnce({ data: { rtmpsUrl: 'rtmps://x', streamKey: 'k', expiresAt: 't' }, error: null });
    await expect(streamApi.credentials('s1', 0)).resolves.toMatchObject({ rtmpsUrl: 'rtmps://x' });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('gives up after three attempts', async () => {
    invoke.mockImplementation(async () => ({ data: null, error: httpError('PROVIDER_UNAVAILABLE') }));
    await expect(streamApi.credentials('s1', 0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('does not retry other errors', async () => {
    invoke.mockImplementation(async () => ({ data: null, error: httpError('FORBIDDEN', 403) }));
    const failure = await streamApi.credentials('s1', 0).catch(error => error);
    expect(failure).toBeInstanceOf(StreamApiError);
    expect(failure.code).toBe('FORBIDDEN');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe('streamApi.get', () => {
  beforeEach(() => {
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
  });

  it('reads one stream by id, including why it ended', async () => {
    query.maybeSingle.mockResolvedValue({ data: {
      id: 's1', match_id: 'm', sport: 'CRICKET', status: 'ENDED', visibility: 'PUBLIC', playback_url: null,
      replay_url: null, started_at: null, ended_at: 'e', created_at: 'c', end_reason: 'ADMIN',
    }, error: null });
    await expect(streamApi.get('s1')).resolves.toMatchObject({ id: 's1', status: 'ENDED', endReason: 'ADMIN' });
    expect(from).toHaveBeenCalledWith('match_streams');
    expect(query.eq).toHaveBeenCalledWith('id', 's1');
  });

  it('returns undefined for a stream the user cannot see', async () => {
    query.maybeSingle.mockResolvedValue({ data: null, error: null });
    await expect(streamApi.get('s1')).resolves.toBeUndefined();
  });
});

describe('mapMatchStream', () => {
  it('maps nullable columns to optional fields', () => {
    expect(mapMatchStream({
      id: 's', match_id: 'm', sport: 'CRICKET', status: 'LIVE', visibility: 'PUBLIC', playback_url: null,
      replay_url: null, started_at: null, ended_at: null, created_at: 'c',
    })).toEqual({ id: 's', matchId: 'm', sport: 'CRICKET', status: 'LIVE', visibility: 'PUBLIC', createdAt: 'c',
      playbackUrl: undefined, replayUrl: undefined, startedAt: undefined, endedAt: undefined,
      provider: 'CLOUDFLARE', youtube: undefined, burnedInScore: false });
  });

  it('maps a YouTube stream with its embed details', () => {
    const stream = mapMatchStream({
      id: 's', match_id: 'm', sport: 'CRICKET', status: 'LIVE', visibility: 'PUBLIC', playback_url: null,
      replay_url: null, started_at: null, ended_at: null, created_at: 'c', provider: 'YOUTUBE',
      youtube_video_id: 'abc_123', youtube_channel_kind: 'ORGANISER', youtube_channel_title: 'Club TV',
      youtube_embeddable: false, youtube_latency: 'ultraLow', burned_in_score: true,
    });
    expect(stream.provider).toBe('YOUTUBE');
    expect(stream.youtube).toEqual({ videoId: 'abc_123', channelKind: 'ORGANISER', channelTitle: 'Club TV', embeddable: false,
      watchUrl: 'https://www.youtube.com/watch?v=abc_123', latency: 'ultraLow' });
    expect(stream.burnedInScore).toBe(true);
  });
});

describe('isLiveVideoEnabled', () => {
  it('is on only for the exact string true', () => {
    expect(isLiveVideoEnabled({ EXPO_PUBLIC_ENABLE_LIVE_VIDEO: 'true' })).toBe(true);
    expect(isLiveVideoEnabled({ EXPO_PUBLIC_ENABLE_LIVE_VIDEO: '1' })).toBe(false);
    expect(isLiveVideoEnabled({})).toBe(false);
  });
});
