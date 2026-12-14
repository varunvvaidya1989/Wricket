import { svgDataUri } from '@/lib/wricket/presentation/svg';
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { Image } from 'expo-image';
import { Text } from '@/components/wricket/ui/Text';
import { BroadcastScoreboard } from '@/components/wricket/broadcast/BroadcastGraphics';
import { ballsFromCommentary, creaseState } from '@/lib/wricket/presentation/broadcast';
import { StatusBadge } from '@/components/wricket/ui/StatusBadge';
import { colors } from '@/lib/wricket/presentation/design';
import { matchStatus } from '@/lib/wricket/presentation/status';
import { formatOver } from '@/lib/wricket/domain/scoring';
import type { CloudLiveMatch } from '@/lib/supabase/liveMatchApi';

/**
 * Score panel above the match tabs. `compact` (live video on screen, whose
 * score bar already carries the detail) shrinks it to one line so the tabs
 * stay near the top.
 */
export function SpectatorMatchHeader({ match, result, compact = false }: { match: CloudLiveMatch; result: string; compact?: boolean }) {
  const team = match.innings?.battingTeamId === match.teamB.id ? match.teamB : match.teamA;
  const terminal = matchStatus(match.status).terminal;
  const overs = Number(match.rules.oversPerInnings ?? 0);
  if (compact) return <CompactHeader match={match} result={result} terminal={terminal} overs={overs} />;
  if (terminal) return <View style={[styles.header, { backgroundColor: '#292719', paddingVertical: 20 }]}>
    <StatusBadge status={match.status} />
    <Text variant="h1" style={{ color: colors.gold, marginTop: 14, marginBottom: 18 }}>{result}</Text>
    {match.allInnings.map(innings => <View key={innings.id} style={[styles.row, { marginTop: 9 }]}><Text variant="caption" style={{ flex: 1 }}>{innings.battingTeamId === match.teamA.id ? match.teamA.name : match.teamB.name}{match.allInnings.length > 2 ? ` · innings ${innings.sequence}` : ''}</Text><Text variant="mono">{innings.totalRuns}/{innings.totalWickets} ({formatOver(innings.totalBalls)})</Text></View>)}
  </View>;
  if (match.innings) {
    const balls = ballsFromCommentary(match.commentary, match.innings.id);
    const crease = creaseState(balls, id => match.playerNames[id] ?? 'Player');
    const legal = match.score.legalBalls;
    const crr = legal ? (match.score.runs * 6) / legal : 0;
    const target = match.innings.target;
    const ballsLeft = overs ? Math.max(0, overs * 6 - legal) : 0;
    const need = target ? Math.max(0, target - match.score.runs) : undefined;
    const rrr = need !== undefined && ballsLeft ? (need * 6) / ballsLeft : undefined;
    const opponent = team.id === match.teamA.id ? match.teamB : match.teamA;
    return <BroadcastScoreboard
      teamName={team.name}
      contextLine={`Inn ${match.innings.sequence}${overs ? ` · ${overs} ov` : ''} · v ${opponent.shortName}`}
      runs={match.score.runs} wickets={match.score.wickets} legalBalls={legal} oversLimit={overs} target={target}
      live={match.status === 'IN_PROGRESS' || match.status === 'LIVE'}
      balls={balls}
      stats={[
        { label: 'CRR', value: crr.toFixed(2) },
        rrr !== undefined ? { label: 'RRR', value: rrr.toFixed(2), tone: rrr > crr ? 'danger' : 'accent' } : { label: 'PROJ', value: overs ? String(Math.round(match.score.runs + (crr * ballsLeft) / 6)) : '—' },
        { label: 'P’SHIP', value: `${crease.partnership.runs}(${crease.partnership.balls})`, tone: 'gold' },
      ]}
      banner={need !== undefined ? need === 0 ? 'Target reached' : `Need ${need}${overs ? ` from ${ballsLeft} ball${ballsLeft === 1 ? '' : 's'}` : ' runs'}` : undefined}
    />;
  }
  return <View style={styles.header}>
    <Image pointerEvents="none" source={{ uri: svgDataUri('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#1e2c20"/><stop offset="1" stop-color="#0e1811"/></linearGradient></defs><path fill="url(#g)" d="M0 0h400v200H0z"/></svg>') }} contentFit="fill" style={StyleSheet.absoluteFill} />
    <View style={styles.row}><StatusBadge status={match.status} /><Text variant="overline" tone="muted">{match.format}{overs ? ` · ${overs} OVERS` : ''}</Text></View>
    <Text variant="h3" style={{ marginTop: 16 }}>Waiting for play to begin</Text>
  </View>;
}
function CompactHeader({ match, result, terminal, overs }: { match: CloudLiveMatch; result: string; terminal: boolean; overs: number }) {
  if (terminal || !match.innings) {
    return <View style={[styles.compact, styles.row]} accessibilityRole="summary">
      <StatusBadge status={match.status} />
      <Text variant="caption" numberOfLines={1} style={[{ flex: 1, textAlign: 'right' }, terminal && { color: colors.gold }]}>{terminal ? result : 'Waiting for play to begin'}</Text>
    </View>;
  }
  const team = match.innings.battingTeamId === match.teamB.id ? match.teamB : match.teamA;
  const legal = match.score.legalBalls;
  const crr = legal ? (match.score.runs * 6) / legal : 0;
  const target = match.innings.target;
  const need = target ? Math.max(0, target - match.score.runs) : undefined;
  const ballsLeft = overs ? Math.max(0, overs * 6 - legal) : 0;
  const context = need !== undefined
    ? need === 0 ? 'Target reached' : `Need ${need}${overs ? ` from ${ballsLeft}` : ''}`
    : `CRR ${crr.toFixed(2)}`;
  return <View style={[styles.compact, styles.row]} accessible accessibilityRole="summary"
    accessibilityLabel={`${team.name} ${match.score.runs} for ${match.score.wickets} after ${formatOver(legal)} overs. ${context}.`}>
    <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8, flexShrink: 1 }}>
      <Text variant="bodyStrong" numberOfLines={1} style={{ flexShrink: 1 }}>{team.shortName}</Text>
      <Text variant="h3" style={{ fontVariant: ['tabular-nums'] }}>{match.score.runs}-{match.score.wickets}</Text>
      <Text variant="mono" tone="muted">({formatOver(legal)}{overs ? `/${overs}` : ''})</Text>
    </View>
    <Text variant="caption" numberOfLines={1} style={{ color: need !== undefined ? colors.gold : colors.textMuted }}>{context}</Text>
  </View>;
}

const styles = StyleSheet.create({ compact: { paddingHorizontal: 18, paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.border, backgroundColor: colors.bg }, header: { paddingHorizontal: 18, paddingVertical: 13, borderBottomWidth: 1, borderColor: colors.border, overflow: 'hidden' }, row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 } });
