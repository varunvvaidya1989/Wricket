import React from 'react';
import { StyleSheet, View } from 'react-native';

import { Text } from '@/components/wricket/ui/Text';
import type { RacquetScoreSnapshot } from '@/lib/streaming/contract';
import { racquetScoreAccessibilityLabel } from '@/lib/streaming/racquetScoreSnapshot';
import { broadcastPalette as palette } from '@/lib/wricket/presentation/broadcast';
import { colors, fonts } from '@/lib/wricket/presentation/design';

/**
 * TV-style two-row racquet score bar: serve dot, name, completed game (or
 * set) columns (FULL only), current points, plus a context tag (GAME POINT,
 * MATCH POINT, INTERVAL) and status. It does not position itself: place it in
 * an absolutely positioned corner of the video (bottom-left on the player).
 * `compact` drops the completed-game columns for a games-won count and uses
 * smaller type, for small previews.
 */
export function RacquetScoreBug({ score, compact = false }: { score: RacquetScoreSnapshot; compact?: boolean }) {
  const finished = score.status === 'COMPLETED' || score.status === 'ABANDONED';
  const full = score.detail === 'FULL';
  const showRounds = full && !compact && score.rounds.length > 0;
  const showUnits = !showRounds;
  const tag = finished ? (score.status === 'ABANDONED' ? 'ABANDONED' : 'FINAL')
    : score.status === 'SCHEDULED' ? 'STARTING SOON'
      : [score.currentUnitLabel, score.context].filter(Boolean).join(' · ');
  const strongTag = !finished && (score.context === 'MATCH POINT' || score.context === 'SET POINT');
  const winnerSide = score.winnerName ? score.sides.findIndex(side => side.name === score.winnerName) : -1;
  return <View pointerEvents="none" accessible accessibilityRole="text" accessibilityLabel={racquetScoreAccessibilityLabel(score)}
    style={[styles.bug, compact && styles.bugCompact]}>
    {tag ? <View style={[styles.tag, strongTag && styles.tagStrong]}>
      <Text style={[styles.tagText, compact && styles.tagTextCompact, strongTag && styles.tagTextStrong]} numberOfLines={1}>{tag}</Text>
    </View> : null}
    {score.sides.map((side, index) => {
      const won = finished && winnerSide === index;
      return <View key={index} style={[styles.row, compact && styles.rowCompact, index === 0 && styles.rowDivider]}>
        {full ? <View style={[styles.serve, side.serving && styles.serveOn]} /> : null}
        <Text style={[styles.name, compact && styles.nameCompact, won && styles.nameWon]} numberOfLines={1}>{side.name}</Text>
        {showRounds ? score.rounds.map((round, roundIndex) => {
          const own = round[index as 0 | 1];
          const other = round[index === 0 ? 1 : 0];
          return <Text key={roundIndex} style={[styles.round, own > other && styles.roundWon]}>{own}</Text>;
        }) : null}
        {showUnits ? <Text style={[styles.round, compact && styles.roundCompact]}>{side.unitsWon}</Text> : null}
        {!finished ? <View style={[styles.points, compact && styles.pointsCompact]}>
          <Text style={[styles.pointsText, compact && styles.pointsTextCompact]} numberOfLines={1}>{side.currentScore}</Text>
        </View> : null}
      </View>;
    })}
  </View>;
}

const styles = StyleSheet.create({
  bug: {
    alignSelf: 'flex-start', minWidth: 150, maxWidth: '100%', overflow: 'hidden',
    backgroundColor: 'rgba(7, 16, 11, 0.9)', borderLeftWidth: 3, borderColor: colors.accent, borderRadius: 4,
  },
  bugCompact: { minWidth: 120 },
  tag: { paddingHorizontal: 8, paddingVertical: 2, backgroundColor: 'rgba(166, 244, 119, 0.14)' },
  tagStrong: { backgroundColor: palette.six },
  tagText: { fontFamily: fonts.mono, fontSize: 8.5, lineHeight: 12, letterSpacing: 1, color: colors.accent },
  tagTextCompact: { fontSize: 7.5, lineHeight: 10 },
  tagTextStrong: { color: colors.accentInk },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 20, paddingLeft: 6, gap: 6 },
  rowCompact: { minHeight: 17, gap: 4 },
  rowDivider: { borderBottomWidth: 1, borderColor: '#ffffff14' },
  serve: { width: 6, height: 6, borderRadius: 3 },
  serveOn: { backgroundColor: palette.six },
  name: { flexShrink: 1, minWidth: 40, maxWidth: 170, fontFamily: fonts.display, fontSize: 12.5, lineHeight: 16, color: '#ffffff', marginRight: 4 },
  nameCompact: { fontSize: 11, lineHeight: 14, maxWidth: 130 },
  nameWon: { color: colors.accent },
  round: { minWidth: 16, textAlign: 'center', fontFamily: fonts.mono, fontSize: 11, lineHeight: 15, color: '#9fb5a3', fontVariant: ['tabular-nums'] },
  roundCompact: { fontSize: 10, lineHeight: 13 },
  roundWon: { color: '#ffffff' },
  points: { minWidth: 30, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 5, backgroundColor: colors.accent, marginLeft: 'auto' },
  pointsCompact: { minWidth: 26 },
  pointsText: { fontFamily: fonts.display, fontSize: 14, lineHeight: 18, color: colors.accentInk, fontVariant: ['tabular-nums'] },
  pointsTextCompact: { fontSize: 12, lineHeight: 15 },
});
