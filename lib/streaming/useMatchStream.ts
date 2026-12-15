import { useCallback, useEffect, useRef, useState } from 'react';

import { getSupabaseClient } from '@/lib/supabase/client';

import { isLiveVideoEnabled, type MatchStream, type StreamSport } from './contract';
import { matchColumnFor, streamApi } from './streamApi';

export interface MatchStreamState {
  stream?: MatchStream;
  loading: boolean;
  error?: string;
  /** Load the stream again, for example from a Retry button. */
  reload: () => void;
}

/**
 * The newest stream for a match, kept fresh through realtime. Does nothing
 * (no query, no channel) unless live video is enabled. `sport` says which kind
 * of match id this is (CRICKET: public.matches, racquet sports:
 * public.sport_scoring_matches).
 */
export function useMatchStream(matchId: string | undefined, sport: StreamSport = 'CRICKET'): MatchStreamState {
  const enabled = isLiveVideoEnabled() && Boolean(matchId);
  const [stream, setStream] = useState<MatchStream>();
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string>();
  const version = useRef(0);

  const load = useCallback(async () => {
    if (!enabled || !matchId) return;
    const request = ++version.current;
    try {
      const next = await streamApi.getForMatch(matchId, sport);
      if (request !== version.current) return;
      setStream(next);
      setError(undefined);
    } catch (cause) {
      if (request === version.current) setError(cause instanceof Error ? cause.message : 'Live video is unavailable.');
    } finally {
      if (request === version.current) setLoading(false);
    }
  }, [enabled, matchId, sport]);

  useEffect(() => {
    const requests = version;
    setStream(undefined);
    setError(undefined);
    setLoading(enabled);
    if (!enabled || !matchId) return;
    void load();
    const unsubscribe = streamApi.subscribeToMatch(matchId, () => { void load(); }, sport);
    return () => { requests.current += 1; unsubscribe(); };
  }, [enabled, load, matchId, sport]);

  const reload = useCallback(() => { void load(); }, [load]);
  return { stream, loading, error, reload };
}

const BADGE_REFRESH_MS = 60_000;

type LiveIdsQueryClient = {
  from: (table: 'match_streams') => {
    select: (columns: string) => {
      in: (column: string, values: readonly string[]) => {
        in: (column: 'status', values: readonly string[]) => PromiseLike<{ data: unknown; error: unknown }>;
      };
    };
  };
};

/**
 * Which of `ids` (matches of one sport) have a LIVE or RECONNECTING stream the
 * user may see, in one query. Undefined on error, so callers keep the last set.
 */
export async function loadLiveVideoMatchIds(client: LiveIdsQueryClient, ids: readonly string[], sport: StreamSport): Promise<ReadonlySet<string> | undefined> {
  const column = matchColumnFor(sport);
  const { data, error } = await client.from('match_streams')
    .select(column)
    .in(column, ids)
    .in('status', ['LIVE', 'RECONNECTING']);
  if (error) return undefined;
  const rows = (data ?? []) as Record<string, string | null>[];
  return new Set(rows.map(row => row[column]).filter((id): id is string => Boolean(id)));
}

/**
 * Which of the listed matches currently have live video, from one query for
 * all IDs (no realtime channel per card). Refreshes when the list changes and
 * once a minute. Empty unless live video is enabled. All ids must be matches
 * of `sport` (default CRICKET); call once per sport for mixed lists.
 */
export function useLiveVideoMatchIds(matchIds: readonly string[], sport: StreamSport = 'CRICKET'): ReadonlySet<string> {
  const enabled = isLiveVideoEnabled();
  const key = [...new Set(matchIds)].sort().join(',');
  const [live, setLive] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!enabled || !key) { setLive(new Set()); return; }
    let active = true;
    const ids = key.split(',');
    const load = async () => {
      const next = await loadLiveVideoMatchIds(getSupabaseClient() as unknown as LiveIdsQueryClient, ids, sport);
      // A badge is a hint: on failure keep the last known set rather than showing an error.
      if (active && next) setLive(next);
    };
    void load().catch(() => undefined);
    const timer = setInterval(() => { void load().catch(() => undefined); }, BADGE_REFRESH_MS);
    return () => { active = false; clearInterval(timer); };
  }, [enabled, key, sport]);

  return live;
}
