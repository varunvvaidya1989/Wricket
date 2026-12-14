import React, { useEffect, useMemo } from 'react';
import { StyleSheet, View, type ViewStyle } from 'react-native';
import { Image } from 'expo-image';
import Animated, {
  Easing, FadeIn, FadeInDown, ZoomIn, useAnimatedStyle, useSharedValue, withRepeat, withSequence, withSpring, withTiming,
} from 'react-native-reanimated';

import { Text } from '@/components/wricket/ui/Text';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { colors, fonts } from '@/lib/wricket/presentation/design';
import { svgDataUri } from '@/lib/wricket/presentation/svg';
import {
  ballToken, broadcastPalette as palette, creaseState, currentOver, inningsProgress, momentum, overSummaries, oversText, strikeRate,
  type BallTone, type BatterLine, type BowlerLine, type BroadcastBall,
} from '@/lib/wricket/presentation/broadcast';
import { manhattanSvg, momentumTrackSvg, progressRingSvg, stadiumBackdropSvg } from '@/lib/wricket/presentation/broadcastSvg';

const toneColor: Record<BallTone, string> = palette;
const glow = (color: string, blur = 14) => `0px 0px ${blur}px ${color}88`;

/** Pulsing "LIVE" pill: a breathing dot plus an expanding halo. */
export function LivePill({ label = 'LIVE' }: { label?: string }) {
  const reduced = useReducedMotion();
  const pulse = useSharedValue(0);
  useEffect(() => {
    if (reduced) { pulse.value = 0; return; }
    pulse.value = withRepeat(withTiming(1, { duration: 1400, easing: Easing.out(Easing.quad) }), -1, false);
  }, [pulse, reduced]);
  const halo = useAnimatedStyle(() => ({ opacity: 0.55 * (1 - pulse.value), transform: [{ scale: 1 + pulse.value * 1.6 }] }));
  return <View accessibilityLabel={label} style={styles.livePill}>
    <View style={styles.liveDotWrap}><Animated.View style={[styles.liveHalo, halo]} /><View style={styles.liveDot} /></View>
    <Text style={styles.liveText}>{label}</Text>
  </View>;
}

/** Circular progress ring with a value in the centre. */
export function ProgressRing({ fraction, value, caption, size = 104 }: { fraction: number; value: string; caption: string; size?: number }) {
  const uri = useMemo(() => svgDataUri(progressRingSvg(fraction)), [fraction]);
  return <View accessibilityLabel={`${value} ${caption.toLowerCase()}`} style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
    <Animated.View key={uri} entering={FadeIn.duration(260)} style={StyleSheet.absoluteFill}>
      <Image source={{ uri }} style={StyleSheet.absoluteFill} contentFit="contain" />
    </Animated.View>
    <Text style={[styles.ringValue, size < 90 && { fontSize: 17, lineHeight: 20 }]}>{value}</Text>
    <Text style={[styles.ringCaption, size < 90 && { fontSize: 6.5 }]}>{caption}</Text>
  </View>;
}

/** Big score with a springy bump whenever runs or wickets change. */
function ScoreDigits({ runs, wickets, compact }: { runs: number; wickets: number; compact?: boolean }) {
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  useEffect(() => {
    if (reduced) return;
    scale.value = withSequence(withTiming(1.08, { duration: 110 }), withSpring(1, { damping: 9, stiffness: 180 }));
  }, [runs, wickets, reduced, scale]);
  const bump = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  return <Animated.View accessibilityLabel={`Score ${runs} for ${wickets}`} style={[{ flexDirection: 'row', alignItems: 'baseline', transformOrigin: 'left' } as ViewStyle, bump]}>
    <Text style={[styles.runs, compact && styles.runsCompact]}>{runs}</Text>
    <Text style={[styles.wickets, compact && styles.wicketsCompact]}>/{wickets}</Text>
  </Animated.View>;
}

export interface BroadcastStat { label: string; value: string; tone?: 'accent' | 'gold' | 'danger' }

/**
 * Broadcast scoreboard hero shared by live viewers and the scorer.
 * Floodlit stadium backdrop, animated score, progress ring, stat chips and the over orbs.
 */
export function BroadcastScoreboard({
  teamName, contextLine, runs, wickets, legalBalls, oversLimit, target, stats, banner, balls, compact = false, live = true, children,
}: {
  teamName: string; contextLine: string; runs: number; wickets: number; legalBalls: number; oversLimit: number;
  target?: number; stats: BroadcastStat[]; banner?: string; balls: BroadcastBall[]; compact?: boolean; live?: boolean;
  children?: React.ReactNode;
}) {
  const backdrop = useMemo(() => svgDataUri(stadiumBackdropSvg()), []);
  const progress = inningsProgress(runs, legalBalls, oversLimit, target);
  const over = currentOver(balls);
  return <View style={[styles.board, compact && styles.boardCompact]}>
    <Image pointerEvents="none" source={{ uri: backdrop }} style={StyleSheet.absoluteFill} contentFit="fill" />
    {children}
    <View style={styles.boardTop}>
      {live ? <LivePill /> : <View />}
      <Text style={styles.context} numberOfLines={1}>{contextLine}</Text>
    </View>
    <View style={styles.boardMain}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={styles.teamRow}><View style={styles.teamBadge}><Text style={styles.teamBadgeText}>{teamName.trim()[0]?.toUpperCase() ?? '?'}</Text></View><Text style={styles.teamName} numberOfLines={1}>{teamName}</Text></View>
        <ScoreDigits runs={runs} wickets={wickets} compact={compact} />
        <Text style={styles.overs}>{oversText(legalBalls)}{oversLimit ? <Text style={styles.oversDim}> / {oversLimit} ov</Text> : ' ov'}</Text>
      </View>
      <ProgressRing fraction={progress.fraction} value={progress.value} caption={progress.caption} size={compact ? 84 : 104} />
    </View>
    {stats.length ? <View style={styles.statRow}>{stats.map(stat => <View key={stat.label} style={styles.stat}>
      <Text style={styles.statLabel}>{stat.label}</Text>
      <Text style={[styles.statValue, stat.tone === 'accent' && { color: palette.accent }, stat.tone === 'gold' && { color: palette.six }, stat.tone === 'danger' && { color: palette.wicket }]}>{stat.value}</Text>
    </View>)}</View> : null}
    {banner ? <Animated.View key={banner} entering={FadeInDown.duration(240)} style={styles.banner}><Text style={styles.bannerText}>{banner}</Text></Animated.View> : null}
    <OverOrbs balls={over.balls} remainingLegal={over.remainingLegal} label={balls.length ? `OVER ${over.overNo + 1}` : 'FIRST OVER'} />
  </View>;
}

/** This over as glowing orbs, colour-coded by outcome, with empty sockets for balls to come. */
export function OverOrbs({ balls, remainingLegal, label = 'THIS OVER' }: { balls: BroadcastBall[]; remainingLegal: number; label?: string }) {
  const reduced = useReducedMotion();
  const visible = balls.slice(-9);
  const runs = balls.reduce((sum, ball) => sum + ball.runsBat + ball.runsExtra, 0);
  return <View accessibilityLabel={`${label}: ${visible.map(ball => ballToken(ball).label).join(', ') || 'no balls yet'}`} style={styles.orbsRow}>
    <View style={{ minWidth: 54 }}><Text style={styles.orbsLabel}>{label}</Text><Text style={styles.orbsRuns}>{runs} run{runs === 1 ? '' : 's'}</Text></View>
    <View style={styles.orbs}>
      {visible.map((ball, index) => {
        const token = ballToken(ball);
        const color = toneColor[token.tone];
        const loud = token.tone === 'four' || token.tone === 'six' || token.tone === 'wicket';
        return <Animated.View key={ball.id} entering={reduced || index !== visible.length - 1 ? undefined : ZoomIn.springify().damping(12)}
          style={[styles.orb, { borderColor: color }, loud && { backgroundColor: `${color}26`, boxShadow: glow(color) }, token.tone === 'dot' && { borderColor: '#33433a' }]}>
          <Text style={[styles.orbText, { color: token.tone === 'dot' ? palette.dot : color }, token.label.length > 2 && { fontSize: 9 }]}>{token.label}</Text>
        </Animated.View>;
      })}
      {Array.from({ length: Math.min(remainingLegal, 6) }, (_, index) => <View key={`socket-${index}`} style={styles.socket} />)}
    </View>
  </View>;
}

function SrBar({ runs, balls, color }: { runs: number; balls: number; color: string }) {
  const sr = balls ? (runs * 100) / balls : 0;
  return <View style={styles.srTrack}><View style={[styles.srFill, { width: `${Math.min(100, sr / 2)}%`, backgroundColor: color, boxShadow: glow(color, 8) }]} /></View>;
}

function BatterRow({ batter }: { batter: BatterLine }) {
  const color = batter.onStrike ? palette.accent : palette.four;
  return <View style={styles.crRow}>
    <View style={[styles.strikeMark, { backgroundColor: batter.onStrike ? palette.accent : 'transparent', borderColor: color }]} />
    <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
      <View style={styles.crHead}>
        <Text style={styles.crName} numberOfLines={1}>{batter.name}{batter.onStrike ? ' *' : ''}</Text>
        <Text style={styles.crFigure}>{batter.runs}<Text style={styles.crBalls}> ({batter.balls})</Text></Text>
      </View>
      <SrBar runs={batter.runs} balls={batter.balls} color={color} />
      <Text style={styles.crMeta}>SR {strikeRate(batter.runs, batter.balls)} · {batter.fours}×4 · {batter.sixes}×6</Text>
    </View>
  </View>;
}

/** Batters at the crease with strike-rate bars, the partnership and the bowler's spell. */
export function CreasePanel({ striker, nonStriker, bowler, partnership }: {
  striker?: BatterLine; nonStriker?: BatterLine; bowler?: BowlerLine; partnership: { runs: number; balls: number };
}) {
  if (!striker && !nonStriker && !bowler) return null;
  return <Animated.View entering={FadeInDown.duration(260)} style={styles.panel}>
    <View style={styles.panelHead}><Text style={styles.panelTitle}>AT THE CREASE</Text><Text style={styles.panelAside}>P’SHIP {partnership.runs} ({partnership.balls})</Text></View>
    {striker ? <BatterRow batter={striker} /> : <Text style={styles.crMeta}>New batter coming in…</Text>}
    {nonStriker ? <BatterRow batter={nonStriker} /> : null}
    {bowler ? <View style={[styles.crRow, styles.bowlerRow]}>
      <View style={[styles.strikeMark, { borderColor: palette.six, borderRadius: 2 }]} />
      <View style={{ flex: 1, minWidth: 0 }}><View style={styles.crHead}><Text style={styles.crName} numberOfLines={1}>{bowler.name}</Text>
        <Text style={styles.crFigure}>{bowler.wickets}-{bowler.runs}<Text style={styles.crBalls}> ({oversText(bowler.balls)})</Text></Text></View>
        <Text style={styles.crMeta}>Econ {bowler.balls ? (bowler.runs * 6 / bowler.balls).toFixed(1) : '—'} · {bowler.dots} dot{bowler.dots === 1 ? '' : 's'}</Text></View>
    </View> : null}
  </Animated.View>;
}

/** Runs per over with wicket beads and an average line. */
export function ManhattanChart({ balls, oversLimit }: { balls: BroadcastBall[]; oversLimit: number }) {
  const overs = overSummaries(balls);
  const uri = useMemo(() => svgDataUri(manhattanSvg(overs, oversLimit)), [overs, oversLimit]);
  if (!overs.length) return null;
  const best = overs.reduce((top, over) => over.runs > top.runs ? over : top, overs[0]);
  return <View accessibilityLabel={`Runs per over. Best over ${best.over}: ${best.runs} runs.`} style={styles.panel}>
    <View style={styles.panelHead}><Text style={styles.panelTitle}>MANHATTAN</Text><Text style={styles.panelAside}>BEST · OV {best.over} · {best.runs}</Text></View>
    <Image source={{ uri }} style={{ width: '100%', height: 128 }} contentFit="fill" />
    <View style={styles.legend}><Legend color={palette.four} label="Runs" /><Legend color={palette.wicket} label="Wicket" /><Legend color={palette.six} label="2+ boundaries" /></View>
  </View>;
}

function Legend({ color, label }: { color: string; label: string }) {
  return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}><View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} /><Text style={styles.legendText}>{label}</Text></View>;
}

/** Last-two-overs momentum on a red → gold → green track. */
export function MomentumMeter({ balls }: { balls: BroadcastBall[] }) {
  const reduced = useReducedMotion();
  const state = momentum(balls);
  const track = useMemo(() => svgDataUri(momentumTrackSvg()), []);
  const position = useSharedValue(50);
  useEffect(() => {
    const target = 50 + state.score * 50;
    position.value = reduced ? target : withSpring(target, { damping: 14, stiffness: 90 });
  }, [position, reduced, state.score]);
  const marker = useAnimatedStyle(() => ({ left: `${position.value}%` }));
  if (!balls.length) return null;
  const color = state.score > 0.1 ? palette.accent : state.score < -0.1 ? palette.wicket : palette.six;
  return <View accessibilityLabel={`Momentum: ${state.label}. Last 12 balls at ${state.recentRate.toFixed(1)} an over.`} style={styles.panel}>
    <View style={styles.panelHead}><Text style={styles.panelTitle}>MOMENTUM</Text><Text style={[styles.panelAside, { color }]}>{state.label.toUpperCase()}</Text></View>
    <View style={styles.momentumTrack}>
      <Image source={{ uri: track }} style={StyleSheet.absoluteFill} contentFit="fill" />
      <Animated.View style={[styles.momentumMarker, { borderColor: color, boxShadow: glow(color, 12) }, marker]} />
    </View>
    <View style={styles.momentumEnds}><Text style={styles.legendText}>BOWLING</Text><Text style={styles.legendText}>LAST 12 · {state.recentRate.toFixed(1)} RPO</Text><Text style={styles.legendText}>BATTING</Text></View>
  </View>;
}

/** Two-team win probability bar. */
export function WinProbabilityBar({ batting, bowling, battingPercent }: { batting: string; bowling: string; battingPercent: number }) {
  const reduced = useReducedMotion();
  const share = useSharedValue(50);
  useEffect(() => { share.value = reduced ? battingPercent : withTiming(battingPercent, { duration: 700, easing: Easing.out(Easing.cubic) }); }, [battingPercent, reduced, share]);
  const fill = useAnimatedStyle(() => ({ width: `${share.value}%` }));
  return <View accessibilityLabel={`Win probability: ${batting} ${battingPercent}%, ${bowling} ${100 - battingPercent}%`} style={styles.panel}>
    <View style={styles.panelHead}><Text style={styles.panelTitle}>WIN PROBABILITY</Text><Text style={styles.panelAside}>LIVE MODEL</Text></View>
    <View style={styles.winRow}><Text style={[styles.winTeam, { color: palette.accent }]}>{batting} {battingPercent}%</Text><Text style={[styles.winTeam, { color: palette.four }]}>{100 - battingPercent}% {bowling}</Text></View>
    <View style={styles.winTrack}><Animated.View style={[styles.winFill, fill]} /></View>
  </View>;
}

/** Viewer "broadcast centre": crease, win probability, momentum and manhattan in one stack. */
export function BroadcastCentre({ balls, names, oversLimit, win }: {
  balls: BroadcastBall[]; names: (id: string) => string; oversLimit: number;
  win?: { batting: string; bowling: string; battingPercent: number };
}) {
  const crease = useMemo(() => creaseState(balls, names), [balls, names]);
  if (!balls.length) return null;
  return <View style={{ gap: 12 }}>
    <CreasePanel {...crease} />
    {win ? <WinProbabilityBar {...win} /> : null}
    <MomentumMeter balls={balls} />
    <ManhattanChart balls={balls} oversLimit={oversLimit} />
  </View>;
}

const styles = StyleSheet.create({
  board: { paddingHorizontal: 18, paddingTop: 14, paddingBottom: 14, gap: 12, overflow: 'hidden', borderBottomWidth: 1, borderColor: '#1f3326', backgroundColor: palette.pitchDeep },
  boardCompact: { paddingTop: 10, paddingBottom: 12, gap: 10 },
  boardTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  context: { flexShrink: 1, fontFamily: fonts.mono, fontSize: 9, letterSpacing: 1.2, color: '#9fb5a3', textTransform: 'uppercase' },
  livePill: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: '#ff6b5e1f', borderWidth: 1, borderColor: '#ff6b5e55' },
  liveDotWrap: { width: 8, height: 8, alignItems: 'center', justifyContent: 'center' },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: palette.wicket },
  liveHalo: { position: 'absolute', width: 8, height: 8, borderRadius: 4, backgroundColor: palette.wicket },
  liveText: { fontFamily: fonts.mono, fontSize: 9, letterSpacing: 1.6, color: '#ffb3ab' },
  boardMain: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  teamRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 2 },
  teamBadge: { width: 22, height: 22, borderRadius: 7, alignItems: 'center', justifyContent: 'center', backgroundColor: '#a6f47722', borderWidth: 1, borderColor: '#a6f47755' },
  teamBadgeText: { fontFamily: fonts.display, fontSize: 11, color: palette.accent },
  teamName: { flexShrink: 1, fontFamily: fonts.display, fontSize: 14, color: colors.text, letterSpacing: -0.2 },
  runs: { fontFamily: fonts.display, fontSize: 58, lineHeight: 64, letterSpacing: -3.5, color: '#ffffff', textShadowColor: '#a6f47755', textShadowRadius: 18 },
  runsCompact: { fontSize: 46, lineHeight: 52, letterSpacing: -2.6 },
  wickets: { fontFamily: fonts.display, fontSize: 34, lineHeight: 40, color: '#9fb5a3', marginLeft: 2 },
  wicketsCompact: { fontSize: 28, lineHeight: 34 },
  overs: { fontFamily: fonts.mono, fontSize: 13, color: colors.text, fontVariant: ['tabular-nums'] },
  oversDim: { fontFamily: fonts.mono, fontSize: 13, color: '#77877d' },
  ringValue: { fontFamily: fonts.display, fontSize: 21, lineHeight: 24, color: '#ffffff', letterSpacing: -0.6 },
  ringCaption: { fontFamily: fonts.mono, fontSize: 7, letterSpacing: 1, color: '#9fb5a3' },
  statRow: { flexDirection: 'row', gap: 8 },
  stat: { flex: 1, minWidth: 0, paddingVertical: 8, paddingHorizontal: 10, borderRadius: 12, backgroundColor: '#ffffff0d', borderWidth: 1, borderColor: '#ffffff14' },
  statLabel: { fontFamily: fonts.mono, fontSize: 8, letterSpacing: 1, color: '#86998b' },
  statValue: { marginTop: 2, fontFamily: fonts.display, fontSize: 16, lineHeight: 20, color: colors.text, fontVariant: ['tabular-nums'] },
  banner: { paddingVertical: 9, paddingHorizontal: 12, borderRadius: 12, backgroundColor: '#a6f4771a', borderWidth: 1, borderColor: '#a6f47744' },
  bannerText: { fontFamily: fonts.display, fontSize: 13, color: palette.accent },
  orbsRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  orbsLabel: { fontFamily: fonts.mono, fontSize: 8, letterSpacing: 1.1, color: '#86998b' },
  orbsRuns: { fontFamily: fonts.display, fontSize: 12, color: colors.text, marginTop: 1 },
  orbs: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  orb: { width: 30, height: 30, borderRadius: 15, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0b1610' },
  orbText: { fontFamily: fonts.mono, fontSize: 11, fontVariant: ['tabular-nums'] },
  socket: { width: 30, height: 30, borderRadius: 15, borderWidth: 1, borderStyle: 'dashed', borderColor: '#2c3d33' },
  panel: { padding: 14, gap: 12, borderRadius: 20, borderWidth: 1, borderColor: '#24382b', backgroundColor: '#0e1913', boxShadow: '0px 10px 30px rgba(0, 0, 0, 0.35)' },
  panelHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  panelTitle: { fontFamily: fonts.mono, fontSize: 9, letterSpacing: 1.4, color: '#9fb5a3' },
  panelAside: { fontFamily: fonts.mono, fontSize: 9, letterSpacing: 1, color: '#77877d' },
  crRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  bowlerRow: { paddingTop: 12, borderTopWidth: 1, borderColor: '#1f3024' },
  strikeMark: { width: 8, height: 8, borderRadius: 4, borderWidth: 1.5, marginTop: 5 },
  crHead: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
  crName: { flex: 1, fontFamily: fonts.display, fontSize: 14, color: colors.text },
  crFigure: { fontFamily: fonts.display, fontSize: 17, color: '#ffffff', fontVariant: ['tabular-nums'] },
  crBalls: { fontFamily: fonts.mono, fontSize: 11, color: '#86998b' },
  crMeta: { fontFamily: fonts.mono, fontSize: 9.5, color: '#86998b' },
  srTrack: { height: 4, borderRadius: 2, backgroundColor: '#ffffff12', overflow: 'hidden' },
  srFill: { height: 4, borderRadius: 2 },
  legend: { flexDirection: 'row', gap: 14, flexWrap: 'wrap' },
  legendText: { fontFamily: fonts.mono, fontSize: 8.5, letterSpacing: 0.8, color: '#86998b' },
  momentumTrack: { height: 10, borderRadius: 5, justifyContent: 'center' },
  momentumMarker: { position: 'absolute', width: 18, height: 18, marginLeft: -9, borderRadius: 9, borderWidth: 3, backgroundColor: '#0b1610' },
  momentumEnds: { flexDirection: 'row', justifyContent: 'space-between' },
  winRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  winTeam: { fontFamily: fonts.display, fontSize: 13 },
  winTrack: { height: 8, borderRadius: 4, overflow: 'hidden', backgroundColor: palette.four, flexDirection: 'row' },
  winFill: { height: 8, backgroundColor: palette.accent, borderRightWidth: 2, borderColor: palette.pitchDeep },
});
