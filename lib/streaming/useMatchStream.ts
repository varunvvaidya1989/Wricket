import { useCallback, useEffect, useRef, useState } from 'react';

import { getSupabaseClient } from '@/lib/supabase/client';

import { isLiveVideoEnabled, type MatchStream } from './contract';
import { streamApi } from './streamApi';

export interface MatchStreamState {
  stream?: MatchStream;
  loading: boolean;
  error?: string;
  /** Load the stream again, for example from a Retry button. */
  reload: () => void;
}

/**
 * The newest stream for a match, kept fresh through realtime. Does nothing
 * (no query, no channel) unless live video is enabled.
 */
export function useMatchStream(matchId: string | undefined): MatchStreamState {
  const enabled = isLiveVideoEnabled() && Boolean(matchId);
  const [stream, setStream] = useState<MatchStream>();
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string>();
  const version = useRef(0);

  const load = useCallback(async () => {
    if (!enabled || !matchId) return;
    const request = ++version.current;
    try {
      const next = await streamApi.getForMatch(matchId);
      if (request !== version.current) return;
      setStream(next);
      setError(undefined);
    } catch (cause) {
      if (request === version.current) setError(cause instanceof Error ? cause.message : 'Live video is unavailable.');
    } finally {
      if (request === version.current) setLoading(false);
    }
  }, [enabled, matchId]);

  useEffect(() => {
    const requests = version;
    setStream(undefined);
    setError(undefined);
    setLoading(enabled);
    if (!enabled || !matchId) return;
    void load();
    const unsubscribe = streamApi.subscribeToMatch(matchId, () => { void load(); });
    return () => { requests.current += 1; unsubscribe(); };
  }, [enabled, load, matchId]);

  const reload = useCallback(() => { void load(); }, [load]);
  return { stream, loading, error, reload };
}

const BADGE_REFRESH_MS = 60_000;

/**
 * Which of the listed matches currently have live video, from one query for
 * all IDs (no realtime channel per card). Refreshes when the list changes and
 * once a minute. Empty unless live video is enabled.
 */
export function useLiveVideoMatchIds(matchIds: readonly string[]): ReadonlySet<string> {
  const enabled = isLiveVideoEnabled();
  const key = [...new Set(matchIds)].sort().join(',');
  const [live, setLive] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!enabled || !key) { setLive(new Set()); return; }
    let active = true;
    const ids = key.split(',');
    const load = async () => {
      const { data, error } = await getSupabaseClient().from('match_streams')
        .select('match_id')
        .in('match_id', ids)
        .in('status', ['LIVE', 'RECONNECTING']);
      // A badge is a hint: on failure keep the last known set rather than showing an error.
      if (!active || error) return;
      const rows = (data ?? []) as { match_id: string }[];
      setLive(new Set(rows.map(row => row.match_id)));
    };
    void load().catch(() => undefined);
    const timer = setInterval(() => { void load().catch(() => undefined); }, BADGE_REFRESH_MS);
    return () => { active = false; clearInterval(timer); };
  }, [enabled, key]);

  return live;
}
