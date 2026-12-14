import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Text } from '@/components/wricket/ui/Text';
import {
  createSpoilerGuard, nextReleaseAt, pushSnapshot, releaseDue, type SpoilerGuardState,
} from '@/lib/streaming/spoilerGuard';
import { colors, fonts } from '@/lib/wricket/presentation/design';
import { broadcastPalette as palette, type BallTone } from '@/lib/wricket/presentation/broadcast';

import { scoreBugAccessibilityLabel, type ScoreBugSnapshot } from './streamViewModel';

const toneColor: Record<BallTone, string> = palette;

/**
 * Holds score snapshots back by the video delay (spoiler guard) and returns
 * the one the viewer may see now. While `hold` is true (video paused,
 * buffering or reconnecting) nothing new is released.
 */
export function useSpoilerGuardedSnapshot(snapshot: ScoreBugSnapshot | undefined, delayMs: number, hold: boolean): ScoreBugSnapshot | undefined {
  const [guard, setGuard] = useState<SpoilerGuardState<ScoreBugSnapshot>>(createSpoilerGuard);
  const lastKey = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!snapshot || snapshot.key === lastKey.current) return;
    lastKey.current = snapshot.key;
    setGuard(state => pushSnapshot(state, snapshot, Date.now()));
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

/**
 * Compact score bug for the top-left corner of the video: teams, runs/wickets,
 * overs and this over's balls. Stays within a quarter of the video width.
 */
export function StreamScoreBug({ snapshot }: { snapshot: ScoreBugSnapshot }) {
  return <View pointerEvents="none" accessible accessibilityRole="text" accessibilityLabel={scoreBugAccessibilityLabel(snapshot)} style={styles.bug}>
    <Text style={styles.teams} numberOfLines={1}>{snapshot.batting}<Text style={styles.versus}> v {snapshot.bowling}</Text></Text>
    <Text style={styles.score} numberOfLines={1}>{snapshot.runs}<Text style={styles.wickets}>/{snapshot.wickets}</Text></Text>
    <Text style={styles.overs} numberOfLines={1}>{snapshot.overs} ov</Text>
    {snapshot.balls.length ? <View style={styles.orbs}>
      {snapshot.balls.map(ball => {
        const color = toneColor[ball.tone];
        return <View key={ball.id} style={[styles.orb, { borderColor: ball.tone === 'dot' ? '#33433a' : color }, ball.tone === 'wicket' && { backgroundColor: `${color}33` }]}>
          <Text style={[styles.orbText, { color: ball.tone === 'dot' ? palette.dot : color }]} numberOfLines={1}>{ball.label.length > 2 ? ball.label.slice(0, 2) : ball.label}</Text>
        </View>;
      })}
    </View> : null}
  </View>;
}

const styles = StyleSheet.create({
  bug: {
    position: 'absolute', top: 8, left: 8, maxWidth: '25%', paddingHorizontal: 7, paddingVertical: 5, borderRadius: 8,
    backgroundColor: 'rgba(7, 16, 11, 0.82)', borderWidth: 1, borderColor: '#a6f47740', gap: 1,
  },
  teams: { fontFamily: fonts.display, fontSize: 10, lineHeight: 13, color: colors.text },
  versus: { fontFamily: fonts.mono, fontSize: 8, color: '#86998b' },
  score: { fontFamily: fonts.display, fontSize: 17, lineHeight: 20, color: '#ffffff', fontVariant: ['tabular-nums'] },
  wickets: { fontFamily: fonts.display, fontSize: 12, color: '#9fb5a3' },
  overs: { fontFamily: fonts.mono, fontSize: 8.5, lineHeight: 11, color: '#9fb5a3', fontVariant: ['tabular-nums'] },
  orbs: { flexDirection: 'row', flexWrap: 'wrap', gap: 2, marginTop: 3 },
  orb: { width: 12, height: 12, borderRadius: 6, borderWidth: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0b1610' },
  orbText: { fontFamily: fonts.mono, fontSize: 6, lineHeight: 8 },
});
