import React, { Suspense } from 'react';
import { View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { isCloudMatchId } from '@/components/streaming/publisher/publisherLogic';
import { Button } from '@/components/wricket/ui/Button';
import { Text } from '@/components/wricket/ui/Text';
import { isLiveVideoEnabled } from '@/lib/streaming/contract';
import { colors } from '@/lib/wricket/presentation/design';
import { SportStageLoader } from '@/components/ui/SportStageLoader';

// Loaded on demand: the publisher touches its native view when imported, and
// builds without live video do not link that native code (react-native.config.js).
const GoLiveScreen = React.lazy(() => import('@/components/streaming/publisher/GoLiveScreen')
  .then(module => ({ default: module.GoLiveScreen })));

function Unavailable({ title, detail, onBack }: { title: string; detail: string; onBack: () => void }) {
  return <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
    <View style={{ padding: 18, gap: 12 }}>
      <Text variant="h2">{title}</Text>
      <Text tone="muted">{detail}</Text>
      <Button title="Back" variant="secondary" onPress={onBack} />
    </View>
  </SafeAreaView>;
}

/**
 * Catches a failure to load or start the publisher, for example a JS bundle
 * with live video on running in an app binary built without the native
 * publisher module. Shows a plain message instead of the router error screen.
 */
class PublisherErrorBoundary extends React.Component<{ children: React.ReactNode; onBack: () => void }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <Unavailable title="Live video isn't available in this version of the app" detail="Update SportStage to stream matches from this phone." onBack={this.props.onBack} />;
  }
}

/** Streaming phone: "Go live" for a cricket match. Off unless live video is enabled. */
export default function MatchStreamScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const available = isLiveVideoEnabled() && isCloudMatchId(id);
  const back = () => router.canGoBack() ? router.back() : router.replace('/wricket');
  return <>
    <Stack.Screen options={{ headerShown: false, gestureEnabled: false }} />
    {available ? <PublisherErrorBoundary onBack={back}>
      <Suspense fallback={<SportStageLoader message="Opening live video" />}><GoLiveScreen matchId={id} /></Suspense>
    </PublisherErrorBoundary> : <Unavailable title="Live video is not available" detail="Streaming is not switched on for this match." onBack={back} />}
  </>;
}
