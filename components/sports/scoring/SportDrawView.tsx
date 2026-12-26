import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { OrganiserText as Text } from '@/components/sports/platform/OrganiserText';
import { groupName, knockoutMatchName, knockoutRoundName } from '@/lib/sports/platform/draw';
import { fixtureResult, fixtureStatusLabel } from '@/lib/sports/platform/matchResult';
import { formatZonedDateTimeLabel } from '@/lib/sports/platform/zonedDateTime';
import type { CloudCompetitionDetail, CloudDraw, CloudDrawMatch } from '@/lib/supabase/sportCompetitionApi';
import { radius, spacing } from '@/lib/theme/spacing';
import { colors } from '@/lib/wricket/presentation/design';

/** A confirmed draw, round by round. */
export function SportDrawView({ detail, draw, onPlan }: { detail: CloudCompetitionDetail; draw: CloudDraw; onPlan?: (match: CloudDrawMatch) => void }) {
  const nameOf = (id?: string) => id ? detail.entries.find(entry => entry.id === id)?.displayName ?? 'Entrant' : undefined;
  const venueOf = (id?: string) => detail.venues.find(venue => venue.id === id)?.name;

  if (draw.format === 'ROUND_ROBIN') return <View style={styles.stack}>{draw.layout.map((group, index) => <View key={index} style={styles.card}>
    <Text variant="overline" tone="dim">{draw.layout.length > 1 ? groupName(index + 1) : 'Round robin'} · {draw.matches.filter(match => match.groupNumber === index + 1).length} matches</Text>
    {group.map(id => <Text key={id} variant="bodyStrong">{nameOf(id ?? undefined)}</Text>)}
  </View>)}</View>;

  const roundCount = Math.max(...draw.matches.map(match => match.round));
  const champion = nameOf(draw.matches.find(match => match.round === roundCount)?.winnerEntryId);
  return <View style={styles.stack}>
    {champion ? <View style={[styles.card, { borderColor: colors.accent }]}><Text variant="overline" style={{ color: colors.accent }}>Winner</Text><Text variant="h2">{champion}</Text></View> : null}
    {Array.from({ length: roundCount }, (_, index) => index + 1).map(round => <View key={round} style={styles.round}>
      <Text variant="h2">{knockoutRoundName(round, roundCount)}</Text>
      {draw.matches.filter(match => match.round === round).map(match => {
        const fixture = detail.fixtures.find(item => item.id === match.fixtureId);
        const bye = round === 1 && (!match.entrantAId || !match.entrantBId);
        const plan = fixture ?? match;
        const place = [venueOf(plan.venueId), plan.court].filter(Boolean).join(' · ');
        const walkover = fixture && fixtureResult(fixture)?.outcome === 'WALKOVER';
        const side = (id: string | undefined, feeder: number) => {
          const name = nameOf(id) ?? (bye ? 'Bye' : `Winner of ${knockoutMatchName(round - 1, match.position * 2 + feeder, roundCount)}`);
          const won = Boolean(id && id === match.winnerEntryId);
          return <View style={styles.row}><Text variant="bodyStrong" numberOfLines={1} tone={id ? undefined : 'muted'} style={[styles.flex, won && { color: colors.accent }, Boolean(match.winnerEntryId) && !won && { color: colors.textDim }]}>{name}</Text>{won && !bye ? <Text variant="overline" style={{ color: colors.accent }}>{walkover ? 'Walkover' : 'Won'}</Text> : null}</View>;
        };
        return <View key={match.id} style={styles.card}>
          <View style={styles.row}><Text variant="overline" tone="dim" style={styles.flex}>{knockoutMatchName(round, match.position, roundCount)}</Text>{fixture ? <Text variant="overline" tone="dim">{fixtureStatusLabel(fixture)}</Text> : null}</View>
          {side(match.entrantAId, 0)}{side(match.entrantBId, 1)}
          {bye ? <Text variant="caption" tone="muted">Goes straight through</Text> : plan.scheduledAt || place ? <Text variant="caption" tone="muted">{[plan.scheduledAt ? formatZonedDateTimeLabel(plan.scheduledAt, detail.competition.timezone) : undefined, place].filter(Boolean).join(' · ')}</Text> : null}
          {onPlan && !fixture && !bye ? <Pressable accessibilityRole="button" accessibilityLabel={`Set time for ${knockoutMatchName(round, match.position, roundCount)}`} onPress={() => onPlan(match)} style={styles.link}><Text variant="overline" style={{ color: colors.accent }}>{plan.scheduledAt || place ? 'Change time / court' : 'Set time / court'}</Text></Pressable> : null}
        </View>;
      })}
    </View>)}
  </View>;
}

const styles = StyleSheet.create({
  stack: { gap: 18 }, round: { gap: 10 }, flex: { flex: 1, minWidth: 0 }, row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  card: { padding: spacing.md, gap: 6, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface },
  link: { minHeight: 44, justifyContent: 'center' },
});
