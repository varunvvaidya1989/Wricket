import React from 'react';
import { PixelRatio, StyleSheet, Text, View } from 'react-native';

import { broadcastPalette as palette } from '@/lib/wricket/presentation/broadcast';
import { fonts } from '@/lib/wricket/presentation/design';

import type { BurnInLabels, CricketBurnInLabels, RacquetBurnInLabels } from './burnInLabels';
import { burnInGeometry } from './burnInScheduler';

/**
 * The score bar drawn into the video. Laid out in output pixels of the
 * 1280×720 reference frame (converted to dp here), so the captured PNG is
 * pixel-exact. Shows only what `burnInLabels` allows: team/side names, never
 * player names.
 */
export function BurnInScoreBar({ labels }: { labels: BurnInLabels }) {
  const geometry = burnInGeometry(labels.kind);
  const dp = (px: number) => px / PixelRatio.get();
  const size = { width: dp(geometry.pixelWidth), height: dp(geometry.pixelHeight) };
  return labels.kind === 'CRICKET'
    ? <CricketBar labels={labels} size={size} dp={dp} />
    : <RacquetBar labels={labels} size={size} dp={dp} />;
}

type BarProps<T> = { labels: T; size: { width: number; height: number }; dp: (px: number) => number };

function CricketBar({ labels, size, dp }: BarProps<CricketBurnInLabels>) {
  const text = (px: number) => ({ fontSize: dp(px), lineHeight: dp(px * 1.2) });
  return <View style={[styles.cricket, size, { borderRadius: dp(10), paddingHorizontal: dp(20) }]}>
    <Text numberOfLines={1} style={[styles.team, text(28), { flexShrink: 1 }]}>{labels.batting}</Text>
    <Text style={[styles.score, text(36), { marginHorizontal: dp(18) }]}>{labels.score}</Text>
    <Text style={[styles.muted, text(26)]}>{labels.overs}</Text>
    <View style={{ flex: 1 }} />
    {labels.target ? <Text style={[styles.accent, text(26), { marginRight: dp(18) }]}>{labels.target}</Text> : null}
    <Text numberOfLines={1} style={[styles.muted, text(26), { flexShrink: 1 }]}>v {labels.bowling}</Text>
  </View>;
}

function RacquetBar({ labels, size, dp }: BarProps<RacquetBurnInLabels>) {
  const text = (px: number) => ({ fontSize: dp(px), lineHeight: dp(px * 1.2) });
  const header = [labels.unitLabel, labels.context].filter(Boolean).join(' · ');
  const rowHeight = dp(header ? 40 : 52);
  return <View style={[styles.racquet, size, { borderRadius: dp(10), paddingHorizontal: dp(16), paddingVertical: dp(6) }]}>
    {header ? <Text numberOfLines={1} style={[styles.accent, text(18)]}>{header}</Text> : null}
    {labels.sides.map((side, index) => <View key={index} style={[styles.row, { height: rowHeight }]}>
      <View style={[styles.serve, { width: dp(12), height: dp(12), borderRadius: dp(6), marginRight: dp(10) }, side.serving ? styles.serving : null]} />
      <Text numberOfLines={1} style={[styles.team, text(26), { flex: 1 }]}>{side.label}</Text>
      <Text style={[styles.units, text(28), { width: dp(48) }]}>{side.units}</Text>
      {side.points ? <Text style={[styles.score, text(30), { width: dp(64), textAlign: 'right' }]}>{side.points}</Text> : null}
    </View>)}
  </View>;
}

const styles = StyleSheet.create({
  cricket: { flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(7,16,11,0.9)', overflow: 'hidden' },
  racquet: { justifyContent: 'center', backgroundColor: 'rgba(7,16,11,0.9)', overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center' },
  team: { color: palette.run, fontFamily: fonts.display },
  score: { color: palette.floodlight, fontFamily: fonts.mono },
  units: { color: palette.six, fontFamily: fonts.mono, textAlign: 'center' },
  muted: { color: palette.run, opacity: 0.8, fontFamily: fonts.body },
  accent: { color: palette.accent, fontFamily: fonts.mono },
  serve: { backgroundColor: 'transparent' },
  serving: { backgroundColor: palette.accent },
});
