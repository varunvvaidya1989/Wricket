import React from 'react';
import { type ViewStyle } from 'react-native';
import { useRouter } from 'expo-router';

import { useMatchStream } from '@/lib/streaming/useMatchStream';

import { isCloudMatchId } from './publisher/publisherLogic';
import { WatchVideoCard } from './WatchVideoCard';

/**
 * Opens the match's Live page when it has live video or a replay. Renders
 * nothing otherwise, including for offline matches and in builds without live video.
 */
export function WatchLiveButton({ matchId, style }: { matchId: string; style?: ViewStyle }) {
  const router = useRouter();
  const { stream } = useMatchStream(isCloudMatchId(matchId) ? matchId : undefined);
  return <WatchVideoCard stream={stream} style={style}
    onPress={() => router.push({ pathname: '/wricket/match/[id]/live', params: { id: matchId } })} />;
}
