import React from 'react';
import { StyleSheet, View } from 'react-native';

import { Text } from '@/components/wricket/ui/Text';
import { colors } from '@/lib/wricket/presentation/design';

/** Shown wherever the camera publisher cannot run (the web app). */
export function PublisherUnavailable() {
  return <View style={styles.notice}>
    <Text variant="h3">Stream from the SportStage app</Text>
    <Text tone="muted" style={{ marginTop: 8 }}>
      Going live uses your phone&apos;s camera and microphone, so it needs the SportStage app on Android or iPhone. Open this match in the app to stream it. Viewers can still watch here.
    </Text>
  </View>;
}

const styles = StyleSheet.create({
  notice: { padding: 18, borderRadius: 14, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
});
