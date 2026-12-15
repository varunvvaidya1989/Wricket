import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMatchFeedTopicsForTests } from '@/lib/live/matchFeed';
import { LIVE_MATCHES_TOPIC, matchFeedTopic } from '@/lib/live/matchFeedContract';
import { liveMatchApi } from './liveMatchApi';

interface FakeChannel {
  name: string;
  options: unknown;
  postgres: unknown[];
  broadcast: Map<string, (message: { event?: string; payload?: unknown }) => void>;
  status?: (status: string, error?: Error) => void;
  removed: boolean;
}

const fake = vi.hoisted(() => ({ channels: [] as FakeChannel[] }));

vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove: () => undefined }) } }));
vi.mock('@/lib/supabase/client', () => ({
  getSupabaseClient: () => ({
    realtime: { setAuth: async () => undefined },
    channel: (name: string, options: unknown) => {
      const channel: FakeChannel = { name, options, postgres: [], broadcast: new Map(), removed: false };
      const api = {
        on: (type: string, filter: { event: string }, callback: (message: { event?: string; payload?: unknown }) => void) => {
          if (type === 'broadcast') channel.broadcast.set(filter.event, callback);
          else channel.postgres.push(filter);
          return api;
        },
        subscribe: (callback?: (status: string, error?: Error) => void) => { channel.status = callback; return api; },
        channel,
      };
      fake.channels.push(channel);
      return api;
    },
    removeChannel: async (api: { channel: FakeChannel }) => { api.channel.removed = true; },
  }),
}));

const flush = async () => { await vi.advanceTimersByTimeAsync(0); };

beforeEach(() => {
  vi.useFakeTimers();
  fake.channels.length = 0;
  resetMatchFeedTopicsForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('liveMatchApi subscriptions with the broadcast flag off', () => {
  it('keeps the postgres_changes channels exactly as before', async () => {
    vi.stubEnv('EXPO_PUBLIC_LIVE_BROADCAST', '');
    const stopMatch = liveMatchApi.subscribe('m1', () => undefined);
    const stopList = liveMatchApi.subscribeList(() => undefined);
    await flush();
    expect(fake.channels.map(channel => channel.name)).toEqual([expect.stringMatching(/^live-match:m1:\d+$/), expect.stringMatching(/^live-match-list:\d+$/)]);
    expect(fake.channels[0].postgres).toEqual([
      { event: '*', schema: 'public', table: 'match_snapshots', filter: 'match_id=eq.m1' },
      { event: 'UPDATE', schema: 'public', table: 'matches', filter: 'id=eq.m1' },
    ]);
    expect(fake.channels[1].postgres).toEqual([
      { event: '*', schema: 'public', table: 'matches' },
      { event: '*', schema: 'public', table: 'match_snapshots' },
    ]);
    stopMatch();
    stopList();
  });
});

describe('liveMatchApi subscriptions with the broadcast flag on', () => {
  beforeEach(() => { vi.stubEnv('EXPO_PUBLIC_LIVE_BROADCAST', 'true'); });

  it('subscribe follows the private match topic: change on join, one change per burst, errors reported', async () => {
    const onChange = vi.fn();
    const onError = vi.fn();
    const stop = liveMatchApi.subscribe('m1', onChange, onError);
    await flush();
    const channel = fake.channels[0];
    expect(channel.name).toBe(matchFeedTopic('m1'));
    expect(channel.options).toEqual({ config: { private: true } });
    expect(channel.postgres).toEqual([]);
    channel.status?.('SUBSCRIBED');
    expect(onChange).toHaveBeenCalledTimes(1);
    channel.broadcast.get('event')?.({ event: 'event', payload: {} });
    channel.broadcast.get('snapshot')?.({ event: 'snapshot', payload: {} });
    await vi.advanceTimersByTimeAsync(300);
    expect(onChange).toHaveBeenCalledTimes(2);
    channel.status?.('CHANNEL_ERROR', new Error('denied'));
    expect(onError).toHaveBeenCalledWith('denied');
    stop();
    expect(channel.removed).toBe(true);
  });

  it('subscribeList follows only the live-matches topic and reloads after a rejoin', async () => {
    const onChange = vi.fn();
    const stop = liveMatchApi.subscribeList(onChange);
    await flush();
    expect(fake.channels.map(channel => channel.name)).toEqual([LIVE_MATCHES_TOPIC]);
    const channel = fake.channels[0];
    channel.status?.('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(600);
    expect(onChange).not.toHaveBeenCalled();
    channel.broadcast.get('match')?.({ event: 'match', payload: { matchId: 'm2', status: 'IN_PROGRESS', updatedAt: 't' } });
    channel.broadcast.get('match')?.({ event: 'match', payload: { matchId: 'm3', status: 'IN_PROGRESS', updatedAt: 't' } });
    await vi.advanceTimersByTimeAsync(600);
    expect(onChange).toHaveBeenCalledTimes(1);
    channel.status?.('SUBSCRIBED');
    await vi.advanceTimersByTimeAsync(600);
    expect(onChange).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(600);
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
