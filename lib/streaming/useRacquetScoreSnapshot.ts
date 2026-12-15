import { useCallback, useEffect, useRef, useState } from 'react';

import { getSupabaseClient } from '@/lib/supabase/client';
import { sportScoringApi, type SportCloudScoringEvent } from '@/lib/supabase/sportScoringApi';

import { isLiveVideoEnabled, isStreamingSport, type RacquetScoreSnapshot, type StreamSport } from './contract';
import { buildRacquetScoreSnapshot, racquetScoreFromFeed } from './racquetScoreSnapshot';

export interface RacquetScoreState {
  score?: RacquetScoreSnapshot;
  /** The cloud event log behind a FULL score (signed in); undefined for guests. */
  feedEvents?: readonly SportCloudScoringEvent[];
  error?: string;
}

/** The guest-safe columns of sport_public_live_snapshots the HEADLINE score needs. */
export const GUEST_SCORE_COLUMNS = 'participant_a, participant_b, status, headline_score';

interface GuestRow { participant_a: string | null; participant_b: string | null; status: string | null; headline_score: string | null }

type GuestQueryClient = {
  from: (table: 'sport_public_live_snapshots') => {
    select: (columns: string) => {
      eq: (column: 'scoring_match_id', value: string) => {
        maybeSingle: () => PromiseLike<{ data: unknown; error: { message: string } | null }>;
      };
    };
  };
};

/** HEADLINE score from the public snapshot, or undefined when the match is not published there. */
export async function loadGuestRacquetScore(client: GuestQueryClient, matchId: string, sport: StreamSport): Promise<RacquetScoreSnapshot | undefined> {
  const { data, error } = await client.from('sport_public_live_snapshots').select(GUEST_SCORE_COLUMNS).eq('scoring_match_id', matchId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return undefined;
  const row = data as GuestRow;
  return buildRacquetScoreSnapshot({
    detail: 'HEADLINE', sport, status: row.status ?? 'LIVE', headlineScore: row.headline_score ?? '0-0',
    sideNames: [row.participant_a ?? 'Side A', row.participant_b ?? 'Side B'],
  });
}

let guestChannelCounter = 0;

/**
 * The live score of a racquet-sport match for the video overlay, kept fresh by
 * realtime. Signed in: FULL detail from the sport scoring feed. Guest
 * (`guest: true`): HEADLINE detail from the public live snapshot. Does
 * nothing (no query, no channel) unless live video is enabled and the sport
 * may stream.
 */
export function useRacquetScoreSnapshot(
  matchId: string | undefined,
  sport: StreamSport,
  options: { guest?: boolean } = {},
): RacquetScoreState {
  const guest = options.guest === true;
  const enabled = isLiveVideoEnabled() && isStreamingSport(sport) && sport !== 'CRICKET' && Boolean(matchId);
  const [state, setState] = useState<RacquetScoreState>({});
  const version = useRef(0);

  const load = useCallback(async () => {
    if (!enabled || !matchId) return;
    const request = ++version.current;
    try {
      if (guest) {
        const score = await loadGuestRacquetScore(getSupabaseClient() as unknown as GuestQueryClient, matchId, sport);
        if (request === version.current) setState({ score });
      } else {
        const feed = await sportScoringApi.feed(matchId);
        if (request === version.current) setState({ score: racquetScoreFromFeed(feed, sport), feedEvents: feed.events });
      }
    } catch (cause) {
      // Keep the last score on screen; report the problem alongside it.
      if (request === version.current) setState(current => ({ ...current, error: cause instanceof Error ? cause.message : 'The live score is unavailable.' }));
    }
  }, [enabled, guest, matchId, sport]);

  useEffect(() => {
    const requests = version;
    setState({});
    if (!enabled || !matchId) return;
    void load();
    let unsubscribe: () => void;
    if (guest) {
      const client = getSupabaseClient();
      guestChannelCounter += 1;
      const channel = client.channel(`racquet-score:${matchId}:${guestChannelCounter}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'sport_public_live_snapshots', filter: `scoring_match_id=eq.${matchId}` }, () => { void load(); })
        .subscribe();
      unsubscribe = () => { void client.removeChannel(channel); };
    } else {
      unsubscribe = sportScoringApi.subscribe(matchId, () => { void load(); });
    }
    return () => { requests.current += 1; unsubscribe(); };
  }, [enabled, guest, load, matchId]);

  return state;
}
