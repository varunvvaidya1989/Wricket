import { useLocalSearchParams, useRouter } from 'expo-router';
import React from 'react';
import { StyleSheet, View } from 'react-native';

import { useAuth } from '@/components/providers/AuthProvider';
import { StageButton, StageIntro, StageNotice, StagePage, StageText, stageColors as colors } from '@/components/sports/platform/StageUI';
import { isCloudMatchId } from '@/components/streaming/publisher/publisherLogic';
import { StreamPlayer } from '@/components/streaming/StreamPlayer';
import { isLiveVideoEnabled, isStreamingSport } from '@/lib/streaming/contract';
import { useMatchStream } from '@/lib/streaming/useMatchStream';
import { useRacquetScoreSnapshot } from '@/lib/streaming/useRacquetScoreSnapshot';

const SPORT = 'BADMINTON';

/**
 * Public watch page for a badminton match: the live video with the headline
 * score bar, open to signed-out guests. The stream comes from match_streams
 * under RLS, so a stream the viewer may not see looks exactly like no stream
 * ("No live video"), and the score is only loaded once a visible stream exists.
 */
export default function BadmintonWatchScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const router = useRouter();
  const auth = useAuth();
  const matchId = typeof id === 'string' && isCloudMatchId(id) ? id : undefined;
  const enabled = isLiveVideoEnabled() && isStreamingSport(SPORT);
  const liveVideo = useMatchStream(enabled ? matchId : undefined, SPORT);
  const stream = liveVideo.stream;
  const { score } = useRacquetScoreSnapshot(stream ? matchId : undefined, SPORT, { guest: true });
  const signedIn = Boolean(auth.session);
  const feedRoute = matchId ? `/badminton/match/${matchId}/feed` : undefined;
  const title = score ? `${score.sides[0].name} vs ${score.sides[1].name}` : 'Live video';

  const fullMatch = feedRoute ? signedIn
    ? <StageButton title="Open the full match" onPress={() => router.push({ pathname: '/badminton/match/[id]/feed', params: { id: matchId! } })} />
    : <StageButton title="Sign in for the full scorecard" onPress={() => router.push({ pathname: '/auth', params: { returnTo: feedRoute } })} />
    : null;

  return <StagePage focused title={title} eyebrow="BADMINTON · LIVE VIDEO">
    {enabled && matchId && liveVideo.loading && !stream ? <StageNotice>Checking for live video…</StageNotice>
      : stream ? <>
        <View style={styles.video}>
          <StreamPlayer stream={stream} score={score} onRetry={liveVideo.reload} />
        </View>
        <StageText variant="small" muted>{stream.provider === 'YOUTUBE'
          ? stream.burnedInScore ? 'The score is shown in the video.' : 'The score below the video is held back to match the picture.'
          : 'The score on the video is held back to match the picture.'}</StageText>
        {fullMatch}
      </> : <>
        <StageIntro eyebrow="BADMINTON" title="No live video" description="There is no live video for this match right now." />
        {enabled && matchId && liveVideo.error ? <StageButton title="Try again" onPress={liveVideo.reload} /> : null}
        <StageButton primary title="Live scores" onPress={() => router.replace('/live')} />
      </>}
  </StagePage>;
}

const styles = StyleSheet.create({
  video: { borderWidth: 1, borderColor: colors.border, borderRadius: 16, overflow: 'hidden', backgroundColor: colors.surface },
});
