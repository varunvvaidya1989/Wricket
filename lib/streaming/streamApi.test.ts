import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();
vi.mock('@/lib/supabase/client', () => ({ getSupabaseClient: () => ({ functions: { invoke } }) }));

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

describe('mapMatchStream', () => {
  it('maps nullable columns to optional fields', () => {
    expect(mapMatchStream({
      id: 's', match_id: 'm', sport: 'CRICKET', status: 'LIVE', visibility: 'PUBLIC', playback_url: null,
      replay_url: null, started_at: null, ended_at: null, created_at: 'c',
    })).toEqual({ id: 's', matchId: 'm', sport: 'CRICKET', status: 'LIVE', visibility: 'PUBLIC', createdAt: 'c',
      playbackUrl: undefined, replayUrl: undefined, startedAt: undefined, endedAt: undefined });
  });
});

describe('isLiveVideoEnabled', () => {
  it('is on only for the exact string true', () => {
    expect(isLiveVideoEnabled({ EXPO_PUBLIC_ENABLE_LIVE_VIDEO: 'true' })).toBe(true);
    expect(isLiveVideoEnabled({ EXPO_PUBLIC_ENABLE_LIVE_VIDEO: '1' })).toBe(false);
    expect(isLiveVideoEnabled({})).toBe(false);
  });
});
