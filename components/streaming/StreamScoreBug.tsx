import React, { useEffect, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';

import { Text } from '@/components/wricket/ui/Text';
import {
  createSpoilerGuard, nextReleaseAt, releaseDue, type SpoilerGuardState,
} from '@/lib/streaming/spoilerGuard';
import { colors, fonts } from '@/lib/wricket/presentation/design';
import { broadcastPalette as palette, type BallTone } from '@/lib/wricket/presentation/broadcast';

import { pushKeyedSnapshot } from './keyedSpoilerGuard';
import { scoreBugAccessibilityLabel, type ScoreBugSnapshot } from './streamViewModel';

const toneColor: Record<BallTone, string> = palette;

/**
 * Holds score snapshots back by the video delay (spoiler guard) and returns
 * the one the viewer may see now. While `hold` is true (video paused,
 * buffering or reconnecting) nothing new is released. Generic over any keyed
 * snapshot: cricket ScoreBugSnapshot, RacquetScoreSnapshot, or a screen's
 * whole guarded panel state. Duplicates (same key as the newest) are skipped.
 */
export function useSpoilerGuardedSnapshot<T extends { key: string }>(snapshot: T | undefined, delayMs: number, hold: boolean): T | undefined {
  const [guard, setGuard] = useState<SpoilerGuardState<T>>(createSpoilerGuard);

  useEffect(() => {
    if (!snapshot) return;
    setGuard(state => pushKeyedSnapshot(state, snapshot, Date.now()));
  }, [snapshot]);

  useEffect(() => {
    if (hold) return;
    const due = nextReleaseAt(guard, delayMs);
    if (due === undefined) return;
    const timer = setTimeout(() => setGuard(state => releaseDue(state, Date.now(), delayMs)), Math.max(0, due - Date.now()));
    return () => clearTimeout(timer);
  }, [delayMs, guard, hold]);

  return guard.shown;
}

/** Below this player width the batters and bowler move to a slim strip above the score. */
const WIDE_BAR_MIN_WIDTH = 560;

/**
 * TV-style score bar across the bottom of the video: batting side and score,
 * overs, target, the batters at the crease, the bowler and this over's balls.
 * `placement="below"` lays it out in the normal flow under a player that must
 * not be covered (YouTube) instead of over the bottom of the picture.
 */
export function StreamScoreBug({ snapshot, placement = 'overlay' }: { snapshot: ScoreBugSnapshot; placement?: 'overlay' | 'below' }) {
  const [width, setWidth] = useState(0);
  const wide = width >= WIDE_BAR_MIN_WIDTH;
  const onLayout = (event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width);
  const people = <>
    {snapshot.batters.map((batter, index) => <Text key={batter.id} style={styles.person} numberOfLines={1}>
      {index > 0 ? <Text style={styles.divider}>  ·  </Text> : null}{batter.name} <Text style={styles.figure}>{batter.runs}</Text><Text style={styles.small}> ({batter.balls})</Text>
    </Text>)}
  </>;
  const bowler = snapshot.bowler ? <Text style={styles.person} numberOfLines={1}>
    {snapshot.bowler.name} <Text style={styles.figure}>{snapshot.bowler.wickets}-{snapshot.bowler.runs}</Text><Text style={styles.small}> ({snapshot.bowler.overs})</Text>
  </Text> : null;
  const orbs = snapshot.balls.length ? <View style={styles.orbs}>
    {snapshot.balls.map(ball => {
      const color = toneColor[ball.tone];
      return <View key={ball.id} style={[styles.orb, { borderColor: ball.tone === 'dot' ? '#33433a' : color }, ball.tone === 'wicket' && { backgroundColor: `${color}33` }]}>
        <Text style={[styles.orbText, { color: ball.tone === 'dot' ? palette.dot : color }]} numberOfLines={1}>{ball.label.length > 2 ? ball.label.slice(0, 2) : ball.label}</Text>
      </View>;
    })}
  </View> : null;
  return <View pointerEvents="none" accessible accessibilityRole="text" accessibilityLabel={scoreBugAccessibilityLabel(snapshot)} style={placement === 'below' ? styles.barBelow : styles.bar} onLayout={onLayout}>
    {!wide && (snapshot.batters.length || bowler) ? <View style={styles.strip}>
      <View style={styles.stripPeople}>{people}</View>
      {bowler ? <View style={styles.stripBowler}>{bowler}</View> : null}
    </View> : null}
    <View style={styles.main}>
      <View style={styles.team}><Text style={styles.teamText} numberOfLines={1}>{snapshot.batting}</Text></View>
      <View style={styles.scoreBlock}>
        <Text style={styles.score} numberOfLines={1}>{snapshot.runs}<Text style={styles.wickets}>-{snapshot.wickets}</Text></Text>
        <Text style={styles.overs} numberOfLines={1}>{snapshot.overs} ov{snapshot.target ? <Text style={styles.target}>  ·  TGT {snapshot.target}</Text> : null}</Text>
      </View>
      {wide ? <>
        <View style={[styles.segment, styles.segmentPeople]}>{people}</View>
        {bowler ? <View style={styles.segment}><Text style={styles.label}>BOWLING</Text>{bowler}</View> : null}
      </> : <View style={{ flex: 1 }} />}
      {orbs ? <View style={styles.overBlock}>{orbs}</View> : null}
      <Text style={styles.versus} numberOfLines={1}>v {snapshot.bowling}</Text>
    </View>
  </View>;
}

const styles = StyleSheet.create({
  bar: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  barBelow: { width: '100%', backgroundColor: '#07100b' },
  strip: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 10, paddingVertical: 3,
    backgroundColor: 'rgba(7, 16, 11, 0.72)',
  },
  stripPeople: { flex: 1, flexDirection: 'row', overflow: 'hidden' },
  stripBowler: { flexShrink: 1, maxWidth: '45%' },
  main: {
    flexDirection: 'row', alignItems: 'stretch', minHeight: 34,
    backgroundColor: 'rgba(7, 16, 11, 0.9)', borderTopWidth: 2, borderColor: colors.accent,
  },
  team: { justifyContent: 'center', paddingHorizontal: 10, backgroundColor: colors.accent },
  teamText: { fontFamily: fonts.display, fontSize: 14, letterSpacing: 0.8, color: colors.accentInk },
  scoreBlock: { justifyContent: 'center', paddingHorizontal: 10, borderRightWidth: 1, borderColor: '#ffffff1f' },
  score: { fontFamily: fonts.display, fontSize: 18, lineHeight: 21, color: '#ffffff', fontVariant: ['tabular-nums'] },
  wickets: { fontFamily: fonts.display, fontSize: 18, color: '#ffffff' },
  overs: { fontFamily: fonts.mono, fontSize: 9, lineHeight: 12, color: '#9fb5a3', fontVariant: ['tabular-nums'] },
  target: { fontFamily: fonts.mono, fontSize: 9, color: colors.accent },
  segment: { justifyContent: 'center', paddingHorizontal: 10, borderRightWidth: 1, borderColor: '#ffffff1f', flexShrink: 1 },
  segmentPeople: { flex: 1, flexDirection: 'row', alignItems: 'center' },
  label: { fontFamily: fonts.mono, fontSize: 7.5, letterSpacing: 1, color: '#86998b' },
  person: { fontFamily: fonts.body, fontSize: 11, lineHeight: 14, color: colors.text, flexShrink: 1 },
  figure: { fontFamily: fonts.display, fontSize: 12, color: '#ffffff', fontVariant: ['tabular-nums'] },
  small: { fontFamily: fonts.mono, fontSize: 9, color: '#9fb5a3' },
  divider: { color: '#4b5d51' },
  overBlock: { justifyContent: 'center', paddingHorizontal: 8 },
  orbs: { flexDirection: 'row', gap: 3 },
  orb: { width: 16, height: 16, borderRadius: 8, borderWidth: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0b1610' },
  orbText: { fontFamily: fonts.mono, fontSize: 7.5, lineHeight: 10 },
  versus: { alignSelf: 'center', fontFamily: fonts.mono, fontSize: 8.5, color: '#86998b', paddingRight: 10, paddingLeft: 2 },
});
