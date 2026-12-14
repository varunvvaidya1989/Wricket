import React from 'react';
import { Pressable, StyleSheet, type ViewStyle } from 'react-native';
import { useRouter } from 'expo-router';

import { Text } from '@/components/wricket/ui/Text';
import { useMatchStream } from '@/lib/streaming/useMatchStream';
import { colors, fonts } from '@/lib/wricket/presentation/design';

import { isCloudMatchId } from './publisher/publisherLogic';
import { watchLink } from './streamViewModel';

/**
 * Opens the match's Live page when it has live video or a replay. Renders
 * nothing otherwise, including for offline matches and in builds without live video.
 */
export function WatchLiveButton({ matchId, style }: { matchId: string; style?: ViewStyle }) {
  const router = useRouter();
  const { stream } = useMatchStream(isCloudMatchId(matchId) ? matchId : undefined);
  const link = watchLink(stream);
  if (!link) return null;
  return <Pressable accessibilityRole="button" accessibilityLabel={link.accessibilityLabel}
    onPress={() => router.push({ pathname: '/wricket/match/[id]/live', params: { id: matchId } })}
    style={({ pressed }) => [styles.button, pressed && styles.pressed, style]}>
    <Text style={styles.text}>▶ {link.label}</Text>
  </Pressable>;
}

const styles = StyleSheet.create({
  button: {
    alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 999,
    backgroundColor: colors.accent, borderWidth: 1, borderColor: colors.accentInk,
  },
  pressed: { opacity: 0.8 },
  text: { fontFamily: fonts.mono, fontSize: 12, lineHeight: 16, letterSpacing: 0.6, color: colors.accentInk },
});
