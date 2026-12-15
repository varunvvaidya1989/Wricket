import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { isLiveBroadcastEnabled } from '@/lib/live/matchFeedContract';
import { liveMatchApi, subscribeLiveMatchFeed } from '@/lib/supabase/liveMatchApi';
import { spectatorHistory } from '@/lib/wricket/presentation/spectatorHistory';

import { scoreBugSnapshot, type ScoreBugSnapshot } from './streamViewModel';

/**
 * Live score bar content for a match, following the scorer's updates in real
 * time (the scorer uses a different phone). Undefined until the first innings
 * starts or while the match can't be loaded; keeps the last good value on errors.
 */
export function useLiveScoreSnapshot(matchId: string | undefined): ScoreBugSnapshot | undefined {
  const [snapshot, setSnapshot] = useState<ScoreBugSnapshot>();
  const version = useRef(0);

  const load = useCallback(async () => {
    if (!matchId) return;
    const request = ++version.current;
    try {
      const raw = await liveMatchApi.get(matchId);
      if (request !== version.current || !raw) return;
      const next = scoreBugSnapshot({ ...raw, commentary: spectatorHistory(raw.commentary) });
      setSnapshot(current => current?.key === next?.key ? current : next);
    } catch {
      // Keep showing the last score; the next update or foreground retries.
    }
  }, [matchId]);

  useEffect(() => {
    setSnapshot(undefined);
    if (!matchId) return;
    if (isLiveBroadcastEnabled()) {
      // Broadcast path: one read, then the feed applies each ball (it also
      // resyncs on reconnect and foreground). Errors keep the last score.
      const feed = subscribeLiveMatchFeed(matchId, {
        onUpdate: raw => {
          if (!raw) return;
          const next = scoreBugSnapshot({ ...raw, commentary: spectatorHistory(raw.commentary) });
          setSnapshot(current => current?.key === next?.key ? current : next);
        },
      });
      return () => feed.close();
    }
    void load();
    const unsubscribe = liveMatchApi.subscribe(matchId, () => { void load(); });
    const appState = AppState.addEventListener('change', state => { if (state === 'active') void load(); });
    return () => { version.current += 1; unsubscribe?.(); appState.remove(); };
  }, [load, matchId]);

  return snapshot;
}
