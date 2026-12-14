import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import React from 'react';
import { Pressable, StyleSheet, View, type ViewStyle } from 'react-native';

import { LivePill } from '@/components/wricket/broadcast/BroadcastGraphics';
import { Text } from '@/components/wricket/ui/Text';
import type { MatchStream } from '@/lib/streaming/contract';
import { colors, fonts } from '@/lib/wricket/presentation/design';

import { watchLink } from './streamViewModel';

/**
 * Full-width "watch" card for a match's video: play button, LIVE or REPLAY
 * badge and a short hint. Renders nothing when there is nothing to watch.
 */
export function WatchVideoCard({ stream, onPress, style }: { stream: MatchStream | undefined; onPress: () => void; style?: ViewStyle }) {
  const link = watchLink(stream);
  if (!link) return null;
  const live = stream?.status !== 'ENDED';
  return <Pressable accessibilityRole="button" accessibilityLabel={link.accessibilityLabel} onPress={onPress}
    style={({ pressed }) => [styles.card, pressed && styles.pressed, style]}>
    <View style={styles.play}><MaterialCommunityIcons name="play" size={26} color={colors.accentInk} /></View>
    <View style={styles.copy}>
      <View style={styles.titleRow}>
        {live ? <LivePill label="LIVE" /> : <Text style={styles.replayBadge}>REPLAY</Text>}
        <Text variant="bodyStrong" numberOfLines={1} style={{ flexShrink: 1 }}>{live ? 'Live video' : 'Match replay'}</Text>
      </View>
      <Text variant="caption" tone="muted" numberOfLines={1}>{live ? 'Tap to watch with the live score on screen' : 'Watch the recording of this match'}</Text>
    </View>
    <MaterialCommunityIcons name="chevron-right" size={22} color={colors.textMuted} />
  </Pressable>;
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 64, paddingHorizontal: 12, paddingVertical: 10,
    borderRadius: 14, borderWidth: 1, borderColor: colors.borderStrong, backgroundColor: colors.surfaceElevated,
  },
  pressed: { opacity: 0.85, transform: [{ scale: 0.99 }] },
  play: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.accent },
  copy: { flex: 1, gap: 3 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  replayBadge: {
    fontFamily: fonts.mono, fontSize: 9, letterSpacing: 1.4, color: colors.textMuted,
    paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: colors.border,
  },
});
