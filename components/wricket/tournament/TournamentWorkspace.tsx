import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Text } from '@/components/wricket/ui/Text';
import { Button } from '@/components/wricket/ui/Button';
import { DesignIcon } from '@/components/wricket/ui/DesignIcon';
import { StatusBadge } from '@/components/wricket/ui/StatusBadge';
import { TournamentLogo } from '@/components/wricket/tournament/TournamentLogo';
import { colors } from '@/lib/wricket/presentation/design';
import { iconPaths } from '@/lib/wricket/presentation/icons';
import { tournamentWorkspace, type WorkspaceAction } from '@/lib/wricket/presentation/tournamentWorkspace';
import type { GeneratedFixtureSetup } from '@/lib/supabase/fixturesApi';
import type { Tournament } from '@/lib/wricket/domain/types';

type IconName = keyof typeof iconPaths;
interface Row { action: WorkspaceAction; title: string; detail: string; icon: IconName }

export function TournamentWorkspace({ tournament, teamCount, setup, onAction }: { tournament: Tournament; teamCount: number; setup: GeneratedFixtureSetup; onAction: (action: WorkspaceAction) => void }) {
  const groupIds = setup.stages.filter(stage => stage.type === 'GROUP').map(stage => String(stage.id));
  const model = tournamentWorkspace(teamCount, tournament.plannedTeamCount, setup.matches, groupIds, Boolean(setup.bracket));
  const doneCount = model.steps.filter(step => step.done).length;
  const groups: { title: string; rows: Row[] }[] = [
    { title: 'Build the tournament', rows: [
      { action: 'teams', title: 'Teams & rosters', detail: model.teamDetail, icon: 'users' },
      { action: 'registrations', title: 'Registrations', detail: 'Publication, applications and payment flags', icon: 'flag' },
      { action: 'fixtures', title: 'Fixture plan', detail: model.fixtureDetail, icon: 'calendar' },
      { action: 'bracket', title: 'Winning bracket', detail: model.bracketDetail, icon: 'branch' },
    ] },
    { title: 'People & access', rows: [
      { action: 'organisers', title: 'Organiser access', detail: 'View organisers and manage shared access', icon: 'shield' },
      { action: 'scorers', title: 'Scorer access', detail: 'Choose who can score tournament matches', icon: 'edit' },
    ] },
    { title: 'Presentation', rows: [
      { action: 'details', title: 'Tournament details', detail: 'Venue, private contact and presentation', icon: 'settings' },
      { action: 'sponsors', title: 'Sponsors', detail: 'Your tournament partners', icon: 'star' },
    ] },
  ];

  return <View style={{ gap: 18 }}>
    <View style={styles.identity}>
      <TournamentLogo name={tournament.name} uri={tournament.logoUrl ?? tournament.logoLocalUri} size={56} style={styles.logo} />
      <View style={{ flex: 1, gap: 4 }}>
        <Text variant="overline" tone="muted">ORGANISER WORKSPACE</Text>
        <Text variant="h2" numberOfLines={2}>{tournament.name}</Text>
      </View>
      <StatusBadge kind="tournament" status={tournament.status} />
    </View>

    <View style={styles.progressCard}>
      <View style={styles.progressHead}>
        <Text variant="overline" tone="muted">Setup progress</Text>
        <Text variant="mono" tone="accent">{doneCount}/{model.steps.length}</Text>
      </View>
      <View style={styles.track}><View style={[styles.fill, { width: `${(doneCount / model.steps.length) * 100}%` }]} /></View>
      <View style={styles.steps}>
        {model.steps.map(step => <View key={step.label} style={styles.step}>
          <View style={[styles.stepDot, step.done && styles.stepDotDone]}>
            {step.done ? <DesignIcon name="check" size={11} color={colors.accentInk} /> : null}
          </View>
          <Text variant="caption" tone={step.done ? 'default' : 'muted'} style={styles.stepLabel}>{step.label}</Text>
        </View>)}
      </View>
    </View>

    <View style={styles.nextCard}>
      <Text variant="overline" style={{ color: colors.gold }}>NEXT TASK</Text>
      <Text variant="h3" style={{ marginTop: 10 }}>{model.next.title}</Text>
      <Text tone="muted" style={{ marginTop: 6 }}>{model.next.detail}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Open next task" onPress={() => onAction(model.next.action)}
        style={({ pressed }) => [styles.nextButton, pressed && { opacity: 0.8 }]}>
        <Text variant="bodyStrong" style={{ color: '#1f1a0b' }}>Open next task</Text>
        <DesignIcon name="arrow" size={15} color="#1f1a0b" />
      </Pressable>
    </View>

    {groups.map(group => <View key={group.title} style={{ gap: 8 }}>
      <Text variant="overline" tone="muted">{group.title}</Text>
      <View style={styles.group}>
        {group.rows.map((row, index) => <Pressable key={row.action} accessibilityRole="button" accessibilityLabel={row.title}
          onPress={() => onAction(row.action)}
          style={({ pressed }) => [styles.row, index > 0 && styles.rowDivider, pressed && { backgroundColor: colors.surfaceElevated }]}>
          <View style={styles.rowIcon}><DesignIcon name={row.icon} size={17} color={colors.accent} /></View>
          <View style={{ flex: 1 }}>
            <Text variant="bodyStrong">{row.title}</Text>
            <Text style={styles.rowDetail}>{row.detail}</Text>
          </View>
          <DesignIcon name="arrow" size={16} color={colors.textDim} />
        </Pressable>)}
      </View>
    </View>)}

    <Button title="View tournament" variant="secondary" onPress={() => onAction('view')} />
  </View>;
}

const styles = StyleSheet.create({
  identity: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  logo: { borderWidth: 1, borderColor: colors.borderStrong },
  progressCard: { padding: 16, borderRadius: 18, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, gap: 12 },
  progressHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  track: { height: 6, borderRadius: 3, backgroundColor: colors.bg, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 3, backgroundColor: colors.accent },
  steps: { flexDirection: 'row', gap: 8 },
  step: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6 },
  stepDot: { width: 18, height: 18, borderRadius: 9, borderWidth: 1, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  stepDotDone: { backgroundColor: colors.accent, borderColor: colors.accent },
  stepLabel: { flexShrink: 1, fontSize: 10, lineHeight: 14 },
  nextCard: { padding: 16, borderRadius: 18, borderWidth: 1, borderColor: '#50482b', backgroundColor: '#24221a' },
  nextButton: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 8, minHeight: 44, marginTop: 14, paddingHorizontal: 16, borderRadius: 10, backgroundColor: colors.gold },
  group: { borderRadius: 18, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 14 },
  rowDivider: { borderTopWidth: 1, borderTopColor: colors.border },
  rowIcon: { width: 37, height: 37, borderRadius: 11, borderWidth: 1, borderColor: '#394b38', backgroundColor: '#1e2e20', alignItems: 'center', justifyContent: 'center' },
  rowDetail: { fontSize: 10, lineHeight: 15, color: colors.textMuted, marginTop: 3 },
});
