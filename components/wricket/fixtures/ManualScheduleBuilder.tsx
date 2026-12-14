import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';

import { MatchDateTimePicker } from '@/components/wricket/setup/MatchDateTimePicker';
import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { Text } from '@/components/wricket/ui/Text';
import { colors, fonts } from '@/lib/wricket/presentation/design';
import { manualFixtureError, manualGroupError } from '@/lib/wricket/fixtures/manual-fixture';
import { nextFreeRound } from '@/lib/wricket/fixtures/tournament-match-link';
import { radius, spacing } from '@/lib/theme/spacing';
import type { GeneratedFixtureSetup, ManualFixtureInput } from '@/lib/supabase/fixturesApi';
import type { Team } from '@/lib/wricket/domain/types';

type ManualTeam = Team & { cloudId: string };
type Fixture = GeneratedFixtureSetup['matches'][number];
export interface FixtureSchedule { scheduledAt?: string; venue?: string }
export interface GroupInput { groupId?: string; name: string; teamIds: string[] }

const KNOCKOUT_ROUNDS = [['R16', 'Round of 16'], ['QF', 'Quarter-final'], ['SF', 'Semi-final'], ['F', 'Final'], ['3RD_PLACE', 'Third place']] as const;
const roundLabel = (id?: string) => KNOCKOUT_ROUNDS.find(([value]) => value === id)?.[1];

function tomorrowAtTen(): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(10, 0, 0, 0);
  return date.toISOString();
}

export function ManualScheduleBuilder({
  setup, teams, saving, defaultVenue, canStart,
  onAddStage, onSaveGroup, onDeleteGroup, onAddFixture, onEditFixture, onDeleteFixture, onStartFixture, onRevealForm,
}: {
  setup: GeneratedFixtureSetup;
  teams: Team[];
  saving: boolean;
  defaultVenue?: string;
  canStart: boolean;
  onAddStage: (type: 'GROUP' | 'KNOCKOUT') => Promise<void>;
  onSaveGroup: (input: GroupInput) => Promise<boolean>;
  onDeleteGroup: (groupId: string) => Promise<void>;
  onAddFixture: (input: ManualFixtureInput, schedule: FixtureSchedule) => Promise<boolean>;
  onEditFixture: (fixture: Fixture, input: ManualFixtureInput, schedule: FixtureSchedule) => Promise<boolean>;
  onDeleteFixture: (fixture: Fixture) => void;
  onStartFixture: (fixture: Fixture) => void;
  /** Scrolls the parent so a form at this offset (within the builder) is visible. */
  onRevealForm?: (y: number) => void;
}) {
  const cloudTeams = teams.filter((team): team is ManualTeam => Boolean(team.cloudId));
  const teamName = (id?: string) => cloudTeams.find(team => team.cloudId === id)?.name ?? 'Team to be confirmed';
  const groupStage = setup.stages.find(stage => stage.type === 'GROUP');
  const knockoutStage = setup.stages.find(stage => stage.type === 'KNOCKOUT');
  const groups = useMemo(() => setup.groups.filter(group => group.stage_id === groupStage?.id), [setup.groups, groupStage?.id]);

  // Group form
  const [groupEditingId, setGroupEditingId] = useState<string>();
  const [groupName, setGroupName] = useState('');
  const [groupTeamIds, setGroupTeamIds] = useState<string[]>([]);
  const nextGroupName = `Group ${String.fromCharCode(65 + groups.length)}`;
  const assignedElsewhere = new Set(groups.filter(group => group.id !== groupEditingId).flatMap(group => group.team_ids));
  const unassigned = cloudTeams.filter(team => !groups.some(group => group.team_ids.includes(team.cloudId)));
  const groupProblem = (groupName.trim() || groupTeamIds.length) ? manualGroupError(
    { id: groupEditingId, stageId: groupStage?.id ?? '', name: groupName.trim() || nextGroupName, teamIds: groupTeamIds }, setup.groups, setup.matches,
  ) : undefined;
  const resetGroupForm = () => { setGroupEditingId(undefined); setGroupName(''); setGroupTeamIds([]); };
  const saveGroup = async (input: GroupInput) => { if (await onSaveGroup(input)) resetGroupForm(); };

  // Fixture form
  const manualStages = useMemo(() => setup.stages.filter(stage => stage.config?.manual), [setup.stages]);
  const [stageId, setStageId] = useState('');
  const [groupId, setGroupId] = useState('');
  const [teamAId, setTeamAId] = useState('');
  const [teamBId, setTeamBId] = useState('');
  const [round, setRound] = useState('1');
  const [roundTouched, setRoundTouched] = useState(false);
  const [knockoutRoundName, setKnockoutRoundName] = useState('QF');
  const [datePending, setDatePending] = useState(false);
  const [scheduledAt, setScheduledAt] = useState(tomorrowAtTen);
  const [venue, setVenue] = useState(defaultVenue ?? '');
  const [editing, setEditing] = useState<Fixture>();
  const fixtureFormY = useRef(0);
  const groupFormY = useRef(0);

  const stage = manualStages.find(item => item.id === stageId);
  const stageGroups = useMemo(() => stage?.type === 'GROUP' ? groups : [], [stage?.type, groups]);
  const group = stageGroups.find(item => item.id === groupId);
  const fixtureTeams = stage?.type === 'GROUP' ? cloudTeams.filter(team => group?.team_ids.includes(team.cloudId)) : cloudTeams;

  useEffect(() => {
    if (!manualStages.some(item => item.id === stageId)) setStageId(manualStages[0]?.id ?? '');
  }, [stageId, manualStages]);
  useEffect(() => {
    if (stage?.type !== 'GROUP') { setGroupId(''); return; }
    if (!stageGroups.some(item => item.id === groupId)) setGroupId(stageGroups[0]?.id ?? '');
  }, [groupId, stage?.type, stageGroups]);
  // Suggest the first round both teams are free, until the organiser types one.
  useEffect(() => {
    if (editing || roundTouched || !stageId || !teamAId || !teamBId) return;
    setRound(String(nextFreeRound(setup.matches, stageId, teamAId, teamBId)));
  }, [editing, roundTouched, setup.matches, stageId, teamAId, teamBId]);

  const resetFixtureForm = () => {
    setEditing(undefined); setTeamAId(''); setTeamBId(''); setRoundTouched(false); setRound('1');
    setDatePending(false); setScheduledAt(tomorrowAtTen()); setVenue(defaultVenue ?? '');
  };
  const startEditing = (fixture: Fixture) => {
    setEditing(fixture); setStageId(fixture.stageId); setGroupId(fixture.groupId ?? '');
    setTeamAId(fixture.teamA); setTeamBId(fixture.teamB ?? ''); setRound(String(fixture.round)); setRoundTouched(true);
    if (fixture.roundId && KNOCKOUT_ROUNDS.some(([value]) => value === fixture.roundId)) setKnockoutRoundName(fixture.roundId);
    setDatePending(!fixture.scheduledAt); setScheduledAt(fixture.scheduledAt ?? tomorrowAtTen()); setVenue(fixture.venue ?? defaultVenue ?? '');
    onRevealForm?.(fixtureFormY.current);
  };

  const input: ManualFixtureInput = {
    stageId, groupId: stage?.type === 'GROUP' ? groupId : undefined, teamAId, teamBId, round: Number(round),
    roundName: stage?.type === 'KNOCKOUT' ? knockoutRoundName : undefined,
  };
  const fixtureProblem = manualFixtureError(input, fixtureTeams.map(team => team.cloudId), setup.matches, editing?.id);
  const schedule: FixtureSchedule = { scheduledAt: datePending ? undefined : scheduledAt, venue: venue.trim() || undefined };
  const saveFixture = async () => {
    const saved = editing ? await onEditFixture(editing, input, schedule) : await onAddFixture(input, schedule);
    if (saved) resetFixtureForm();
  };

  const manualFixtures = setup.matches
    .filter(match => manualStages.some(item => item.id === match.stageId))
    .sort((a, b) => (a.scheduledAt ?? '9').localeCompare(b.scheduledAt ?? '9') || a.round - b.round);

  return (
    <View style={styles.section}>
      <View>
        <Text variant="overline" tone="muted">MANUAL SCHEDULE</Text>
        <Text variant="h1" style={{ marginTop: spacing.xs }}>Build your schedule.</Text>
        <Text variant="body" tone="muted" style={{ marginTop: spacing.sm }}>
          Create groups, add each fixture with its date and venue, and start matches from here. Every match counts in standings and the winning bracket.
        </Text>
      </View>

      <View onLayout={event => { groupFormY.current = event.nativeEvent.layout.y; }}>
      <Card>
        <StepTitle step={1} title="Groups" done={groups.length > 0} />
        <Text variant="caption" tone="muted" style={styles.help}>
          Each group has its own points table. Playing one league? Put every team in a single group.
        </Text>
        {groups.map(item => {
          const hasFixtures = setup.matches.some(match => match.groupId === item.id);
          return (
            <View key={item.id} style={styles.listRow}>
              <View style={{ flex: 1 }}>
                <Text variant="bodyStrong">{item.name}</Text>
                <Text variant="caption" tone="muted">{item.team_ids.map(teamName).join(' · ')}</Text>
              </View>
              <Button title="Edit" size="sm" variant="ghost" disabled={saving || !groupStage?.config?.manual}
                accessibilityLabel={`Edit ${item.name}`}
                onPress={() => { setGroupEditingId(item.id); setGroupName(item.name); setGroupTeamIds([...item.team_ids]); onRevealForm?.(groupFormY.current); }} />
              {!hasFixtures && groupStage?.config?.manual ? <Button title="Delete" size="sm" variant="ghost" disabled={saving}
                accessibilityLabel={`Delete ${item.name}`} onPress={() => void onDeleteGroup(item.id)} /> : null}
            </View>
          );
        })}
        {groups.length === 0 && cloudTeams.length >= 2 ? (
          <Button title={`Single league with all ${cloudTeams.length} teams`} variant="secondary" disabled={saving}
            onPress={() => void saveGroup({ name: 'League', teamIds: cloudTeams.map(team => team.cloudId) })} fullWidth />
        ) : null}
        {!groupStage || groupStage.config?.manual ? (
          <View style={{ marginTop: spacing.md }}>
            <FieldLabel>{groupEditingId ? 'EDIT GROUP' : 'NEW GROUP'}</FieldLabel>
            <TextInput accessibilityLabel="Group name" editable={!saving} value={groupName} onChangeText={setGroupName}
              placeholder={groupEditingId ? 'Group name' : nextGroupName} placeholderTextColor={colors.textDim} style={styles.input} />
            <View style={styles.chips}>
              {cloudTeams.map(team => {
                const selected = groupTeamIds.includes(team.cloudId);
                const disabled = saving || (assignedElsewhere.has(team.cloudId) && !selected);
                return <ChoiceChip key={team.id} role="checkbox" label={team.shortName} accessibilityLabel={`Group team ${team.name}`}
                  selected={selected} disabled={disabled}
                  onPress={() => setGroupTeamIds(current => selected ? current.filter(id => id !== team.cloudId) : [...current, team.cloudId])} />;
              })}
            </View>
            {groupProblem && groupTeamIds.length >= 2 ? <Text accessibilityRole="alert" variant="caption" style={styles.error}>{groupProblem}</Text> : null}
            <View style={styles.actionRow}>
              <Button title={groupEditingId ? 'Save group' : 'Add group'} disabled={saving || groupTeamIds.length < 2 || Boolean(groupProblem)}
                loading={saving} style={{ flex: 1 }}
                onPress={() => void saveGroup({ groupId: groupEditingId, name: groupName.trim() || nextGroupName, teamIds: groupTeamIds })} />
              {groupEditingId ? <Button title="Cancel" variant="ghost" disabled={saving} onPress={resetGroupForm} /> : null}
            </View>
            {!groupEditingId && unassigned.length > 0 && groups.length > 0 ? (
              <Text variant="caption" tone="dim" style={{ marginTop: spacing.sm }}>Not in a group yet: {unassigned.map(team => team.shortName).join(', ')}</Text>
            ) : null}
          </View>
        ) : null}
      </Card>
      </View>

      <View onLayout={event => { fixtureFormY.current = event.nativeEvent.layout.y; }}>
      <Card>
        <StepTitle step={2} title={editing ? 'Edit fixture' : 'Fixtures'} done={manualFixtures.length > 0} />
        {manualStages.length === 0 ? (
          <Text variant="caption" tone="muted" style={styles.help}>Create a group or add a knockout stage first.</Text>
        ) : (
          <>
            <Text variant="caption" tone="muted" style={styles.help}>Choose the teams, round and time. Only the fixtures you add are created.</Text>
            {manualStages.length > 1 ? (
              <>
                <FieldLabel>STAGE</FieldLabel>
                <View style={styles.chips}>
                  {manualStages.map(item => <ChoiceChip key={item.id} label={item.type === 'GROUP' ? 'Group stage' : 'Knockout'}
                    disabled={saving || Boolean(editing)} selected={stageId === item.id} onPress={() => { setStageId(item.id); setTeamAId(''); setTeamBId(''); }} />)}
                </View>
              </>
            ) : null}
            {stage?.type === 'GROUP' ? (
              <>
                <FieldLabel>GROUP</FieldLabel>
                <View style={styles.chips}>
                  {stageGroups.map(item => <ChoiceChip key={item.id} label={item.name} disabled={saving || Boolean(editing)}
                    selected={groupId === item.id} onPress={() => { setGroupId(item.id); setTeamAId(''); setTeamBId(''); }} />)}
                </View>
                {stageGroups.length === 0 ? <Text variant="caption" tone="dim">Create a group in step 1 first.</Text> : null}
              </>
            ) : null}
            {stage?.type === 'KNOCKOUT' ? (
              <>
                <FieldLabel>KNOCKOUT ROUND</FieldLabel>
                <View style={styles.chips}>
                  {KNOCKOUT_ROUNDS.map(([value, label]) => <ChoiceChip key={value} label={label} disabled={saving}
                    selected={knockoutRoundName === value} onPress={() => setKnockoutRoundName(value)} />)}
                </View>
              </>
            ) : null}

            <FieldLabel>TEAM A</FieldLabel>
            <View style={styles.chips}>
              {fixtureTeams.map(team => <ChoiceChip key={team.id} label={team.shortName} accessibilityLabel={`Team A ${team.name}`}
                selected={teamAId === team.cloudId} disabled={saving || teamBId === team.cloudId} onPress={() => setTeamAId(team.cloudId)} />)}
            </View>
            <FieldLabel>TEAM B</FieldLabel>
            <View style={styles.chips}>
              {fixtureTeams.map(team => <ChoiceChip key={team.id} label={team.shortName} accessibilityLabel={`Team B ${team.name}`}
                selected={teamBId === team.cloudId} disabled={saving || teamAId === team.cloudId} onPress={() => setTeamBId(team.cloudId)} />)}
            </View>

            <FieldLabel>{stage?.type === 'KNOCKOUT' ? 'ROUND ORDER' : 'ROUND'}</FieldLabel>
            <TextInput accessibilityLabel="Round" editable={!saving} value={round} keyboardType="number-pad"
              onChangeText={value => { setRound(value); setRoundTouched(true); }} style={[styles.input, { width: 90 }]} />
            {stage?.type === 'KNOCKOUT' ? <Text variant="caption" tone="dim" style={styles.hint}>1 for the first knockout round, 2 for the next, and so on.</Text> : null}

            <FieldLabel>DATE AND TIME</FieldLabel>
            <View style={styles.chips}>
              <ChoiceChip label="Set date" selected={!datePending} disabled={saving} onPress={() => setDatePending(false)} />
              <ChoiceChip label="To be confirmed" selected={datePending} disabled={saving} onPress={() => setDatePending(true)} />
            </View>
            {!datePending ? <View style={{ marginBottom: spacing.md }}><MatchDateTimePicker value={scheduledAt} onChange={setScheduledAt} accessibilityLabel="Fixture date and time" /></View> : null}
            <FieldLabel>VENUE</FieldLabel>
            <TextInput accessibilityLabel="Venue" editable={!saving} value={venue} onChangeText={setVenue}
              placeholder="Ground or venue (optional)" placeholderTextColor={colors.textDim} style={styles.input} />

            {teamAId && teamBId && fixtureProblem ? <Text accessibilityRole="alert" variant="caption" style={styles.error}>{fixtureProblem}</Text> : null}
            <View style={styles.actionRow}>
              <Button title={editing ? 'Save fixture' : 'Add fixture'} loading={saving} style={{ flex: 1 }}
                disabled={!stage || saving || Boolean(fixtureProblem) || (stage.type === 'GROUP' && !groupId)}
                onPress={() => void saveFixture()} />
              {editing ? <Button title="Cancel" variant="ghost" disabled={saving} onPress={resetFixtureForm} /> : null}
            </View>
          </>
        )}
      </Card>
      </View>

      {manualFixtures.length > 0 ? (
        <View style={{ gap: spacing.sm }}>
          <Text variant="overline" tone="muted">{manualFixtures.length} FIXTURE{manualFixtures.length === 1 ? '' : 'S'}</Text>
          {manualFixtures.map(match => {
            const stageLabel = match.groupId ? groups.find(item => item.id === match.groupId)?.name ?? 'Group' : roundLabel(match.roundId) ?? 'Knockout';
            const when = match.scheduledAt ? new Date(match.scheduledAt).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Date to be confirmed';
            const open = match.status === 'SCHEDULED';
            return (
              <Card key={match.id}>
                <Text variant="overline" tone="muted">{stageLabel} · ROUND {match.round} · {match.status === 'SCHEDULED' ? 'UPCOMING' : match.status}</Text>
                <Text variant="h3" style={{ marginTop: spacing.xs }}>{teamName(match.teamA)} vs {teamName(match.teamB)}</Text>
                <Text variant="caption" tone="muted" style={{ marginTop: spacing.xs }}>{when}{match.venue ? ` · ${match.venue}` : ''}</Text>
                {open ? (
                  <View style={[styles.actionRow, { marginTop: spacing.md }]}>
                    <Button title="Edit" size="sm" variant="secondary" disabled={saving} accessibilityLabel={`Edit ${teamName(match.teamA)} vs ${teamName(match.teamB)}`} onPress={() => startEditing(match)} />
                    <Button title="Delete" size="sm" variant="ghost" disabled={saving} accessibilityLabel={`Delete ${teamName(match.teamA)} vs ${teamName(match.teamB)}`} onPress={() => onDeleteFixture(match)} />
                    {canStart && match.canonicalMatchId && match.teamB ? <Button title="Start match" size="sm" style={{ flex: 1 }} disabled={saving} onPress={() => onStartFixture(match)} /> : null}
                  </View>
                ) : <Text variant="caption" tone="dim" style={{ marginTop: spacing.sm }}>Locked after the match starts.</Text>}
              </Card>
            );
          })}
        </View>
      ) : null}

      <Card>
        <StepTitle step={3} title="Knockout stage" done={Boolean(knockoutStage)} optional />
        <Text variant="caption" tone="muted" style={styles.help}>
          {knockoutStage
            ? knockoutStage.config?.manual ? 'Add semi-finals, the final and other knockout fixtures in step 2.' : 'The knockout bracket is managed in Winning bracket.'
            : 'Add a knockout stage when you are ready to schedule semi-finals and the final.'}
        </Text>
        {!knockoutStage ? <Button title="Add knockout stage" variant="secondary" disabled={saving || cloudTeams.length < 2}
          onPress={() => void onAddStage('KNOCKOUT')} fullWidth /> : null}
      </Card>
    </View>
  );
}

function StepTitle({ step, title, done, optional }: { step: number; title: string; done: boolean; optional?: boolean }) {
  return (
    <View style={styles.stepTitle}>
      <View style={[styles.stepBadge, done && styles.stepBadgeDone]}>
        <Text variant="caption" style={done ? styles.activeText : undefined}>{done ? '✓' : step}</Text>
      </View>
      <Text variant="h3" style={{ flex: 1 }}>{title}</Text>
      {optional ? <Text variant="caption" tone="dim">Optional</Text> : null}
    </View>
  );
}

function ChoiceChip({ label, accessibilityLabel, selected, disabled, onPress, role = 'radio' }: {
  label: string;
  accessibilityLabel?: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
  role?: 'radio' | 'checkbox';
}) {
  return (
    <Pressable
      accessibilityRole={role} accessibilityLabel={accessibilityLabel ?? label} accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.chip, selected && styles.chipActive, disabled && styles.disabled]}
    >
      <Text variant="caption" style={selected ? styles.activeText : undefined}>{label}</Text>
    </Pressable>
  );
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return <Text variant="caption" tone="muted" style={styles.label}>{children}</Text>;
}

const styles = StyleSheet.create({
  section: { gap: spacing.xl },
  actionRow: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center' },
  help: { marginTop: spacing.xs, marginBottom: spacing.md },
  hint: { marginTop: -spacing.sm, marginBottom: spacing.md },
  label: { marginTop: spacing.md, marginBottom: spacing.sm },
  error: { color: colors.danger, marginBottom: spacing.sm },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingVertical: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.border },
  stepTitle: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  stepBadge: { width: 26, height: 26, borderRadius: 13, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  stepBadgeDone: { backgroundColor: '#243524', borderColor: '#719d59' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginBottom: spacing.md },
  chip: {
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  chipActive: { backgroundColor: '#243524', borderColor: '#719d59' },
  activeText: { color: colors.accent },
  disabled: { opacity: 0.35 },
  input: {
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    color: colors.text,
    fontFamily: fonts.body,
    fontSize: 13,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
});
