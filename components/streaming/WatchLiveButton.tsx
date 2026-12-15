import React from 'react';
import { type ViewStyle } from 'react-native';
import { type Href, useRouter } from 'expo-router';

import { isStreamingSport, type StreamSport } from '@/lib/streaming/contract';
import { useMatchStream } from '@/lib/streaming/useMatchStream';

import { isCloudMatchId } from './publisher/publisherLogic';
import { WatchVideoCard } from './WatchVideoCard';

/**
 * Opens the page that plays the match's live video or replay. Renders nothing
 * otherwise, including for offline matches, sports that cannot stream and in
 * builds without live video. Cricket opens the match's Live page; other
 * sports pass `href` (for example the sport match feed).
 */
export function WatchLiveButton({ matchId, sport = 'CRICKET', href, style }: { matchId: string; sport?: StreamSport; href?: Href; style?: ViewStyle }) {
  const router = useRouter();
  const watchable = isCloudMatchId(matchId) && isStreamingSport(sport) && (sport === 'CRICKET' || href !== undefined);
  const { stream } = useMatchStream(watchable ? matchId : undefined, sport);
  return <WatchVideoCard stream={stream} style={style}
    onPress={() => router.push(href ?? { pathname: '/wricket/match/[id]/live', params: { id: matchId } })} />;
}
