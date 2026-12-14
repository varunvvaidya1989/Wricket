import React from 'react';
import { StyleSheet, View, type ViewStyle } from 'react-native';

import { Text } from '@/components/wricket/ui/Text';
import { colors, fonts } from '@/lib/wricket/presentation/design';

/** "▶ Live video" marker for match cards whose stream is on air. Decorative to touch; read by screen readers. */
export function LiveVideoBadge({ style }: { style?: ViewStyle }) {
  return <View pointerEvents="none" accessible accessibilityLabel="Live video available" style={[styles.badge, style]}>
    <Text style={styles.text}>▶ Live video</Text>
  </View>;
}

const styles = StyleSheet.create({
  badge: {
    alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999,
    backgroundColor: colors.accent, borderWidth: 1, borderColor: colors.accentInk,
  },
  text: { fontFamily: fonts.mono, fontSize: 9, lineHeight: 12, letterSpacing: 0.6, color: colors.accentInk },
});
