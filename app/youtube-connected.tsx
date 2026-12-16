import { Redirect, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import React from 'react';

import { StageButton, StagePage } from '@/components/sports/platform/StageUI';
import { YouTubeConnectCard } from '@/components/streaming/youtube/YouTubeConnectCard';
import { parseConnectNonce, parseConnectResult } from '@/components/streaming/youtube/youtubeConnect';
import { isLiveVideoEnabled } from '@/lib/streaming/contract';

/**
 * Return link from YouTube sign-in: sportstage://youtube-connected?status=…
 * (requirements Y4). Usually openAuthSessionAsync catches it first; when the
 * system opens the app with it instead, show the refreshed connection here.
 * Only `status` and the one-time `nonce` (claimed via youtube-connect `complete`) are read.
 */
export default function YouTubeConnectedScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ status?: string; nonce?: string }>();
  if (!isLiveVideoEnabled()) return <Redirect href={'/account' as Href} />;
  const done = () => router.replace('/account' as Href);
  return <StagePage focused title="YouTube" eyebrow="ACCOUNT" onBack={done}>
    <YouTubeConnectCard result={parseConnectResult(params.status)} nonce={parseConnectNonce(params.nonce)} />
    <StageButton title="Back to account" onPress={done} />
  </StagePage>;
}
