import React, { useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';

import { OrganiserButton as Button } from '@/components/sports/platform/OrganiserButton';
import { OrganiserText as Text } from '@/components/sports/platform/OrganiserText';
import { StageNotice } from '@/components/sports/platform/StageUI';
import {
  drawEntrants, drawIssues, drawMatchCount, groupLayout, groupName, groupQualifiers, knockoutLayout, knockoutMatchName, MAX_KNOCKOUT_ENTRANTS,
  moveToGroup, qualifierLayout, shuffled, swapProblem, swapSlots, type DrawSlot, type SportDrawFormat, type SportDrawLayout,
} from '@/lib/sports/platform/draw';
import { undecidedFixtures } from '@/lib/sports/platform/matchResult';
import { formatZonedDateTime, parseZonedDateTime } from '@/lib/sports/platform/zonedDateTime';
import { sportCompetitionApi, type CloudCompetitionDetail, type CloudDraw, type CloudDrawMatch, type CloudFixtureMatchDraft } from '@/lib/supabase/sportCompetitionApi';
import type { SportStanding } from '@/lib/supabase/sportResultsApi';
import { radius, spacing } from '@/lib/theme/spacing';
import { colors } from '@/lib/wricket/presentation/design';
import { SportDrawView } from './SportDrawView';

type Run = (action: () => Promise<unknown>, title: string) => Promise<void>;
type RenderTieMatches = (matches: CloudFixtureMatchDraft[], onChange: (matches: CloudFixtureMatchDraft[]) => void) => React.ReactNode;
export interface DrawChoice { divisionKey?: string; format?: SportDrawFormat }
interface Props {
  detail: CloudCompetitionDetail; standings: readonly SportStanding[]; saving: boolean; error?: string; run: Run;
  renderTieMatches: RenderTieMatches; onLifecycle: () => void;
}

/** The choice lives in the screen, because every save reloads and remounts this panel. */
export function SportDrawPanel(props: Props & { choice: DrawChoice; onChoose: (choice: DrawChoice) => void }) {
  const { detail, choice, onChoose } = props;
  const divisionKey = choice.divisionKey ?? detail.divisions[0]?.divisionKey ?? 'OPEN';
  const drawOf = (format: SportDrawFormat) => detail.draws.find(draw => draw.divisionKey === divisionKey && draw.format === format);
  const groupsDone = drawOf('ROUND_ROBIN')?.status === 'CONFIRMED';
  const format = choice.format ?? (drawOf('KNOCKOUT') && !groupsDone ? 'KNOCKOUT' : 'ROUND_ROBIN');
  const draw = drawOf(format);
  return <View style={styles.stack}>
    {detail.divisions.length > 1 ? <Choices label="Division" options={detail.divisions.map(item => ({ value: item.divisionKey, label: item.name }))} selected={divisionKey} onSelect={value => onChoose({ divisionKey: value })} /> : null}
    <Choices label="Format" options={[{ value: 'ROUND_ROBIN', label: 'Round robin / groups' }, { value: 'KNOCKOUT', label: 'Knockout' }]} selected={format} onSelect={value => onChoose({ divisionKey, format: value as SportDrawFormat })} />
    {draw?.status === 'CONFIRMED'
      ? <ConfirmedDraw key={draw.id} {...props} draw={draw} />
      : <DrawEditor key={`${divisionKey}-${format}`} {...props} draw={draw} format={format} divisionKey={divisionKey} groups={drawOf('ROUND_ROBIN')} />}
  </View>;
}

function DrawEditor({ detail, standings, saving, error, run, renderTieMatches, onLifecycle, draw, format, divisionKey, groups }: Props & {
  draw?: CloudDraw; format: SportDrawFormat; divisionKey: string; groups?: CloudDraw;
}) {
  const { competition } = detail;
  const isTournament = competition.kind === 'TOURNAMENT';
  const isKnockout = format === 'KNOCKOUT';
  const entrants = useMemo(() => detail.entries.filter(entry => entry.status === 'APPROVED' && entry.divisionKey === divisionKey), [detail.entries, divisionKey]);
  const nameOf = (id: string) => detail.entries.find(entry => entry.id === id)?.displayName ?? 'Entrant';
  const approvedIds = entrants.map(entry => entry.id);
  const afterGroups = isKnockout && groups?.status === 'CONFIRMED';

  const [layout, setLayout] = useState<SportDrawLayout | undefined>(draw?.layout);
  const [seeds, setSeeds] = useState<string[]>(() => (draw?.seeds
    ?? entrants.filter(entry => entry.seed).sort((a, b) => a.seed! - b.seed!).map(entry => entry.id)).filter(id => approvedIds.includes(id)));
  const [legs, setLegs] = useState(draw?.legs ?? 1);
  const [groupCount, setGroupCount] = useState(!isKnockout && draw ? draw.layout.length : 1);
  const [source, setSource] = useState<'GROUPS' | 'ALL'>(afterGroups ? 'GROUPS' : 'ALL');
  const [perGroup, setPerGroup] = useState(2);
  const [tieMatches, setTieMatches] = useState<CloudFixtureMatchDraft[]>(draw?.tieMatches
    ?? groups?.tieMatches ?? [{ format: 'SINGLES', label: 'Singles 1' }, { format: 'DOUBLES', label: 'Doubles 1' }, { format: 'SINGLES', label: 'Singles 2' }]);
  const [selected, setSelected] = useState<DrawSlot>();
  const [notice, setNotice] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const version = useRef(draw?.version ?? 0);
  const drawId = useRef(draw?.id);

  const groupRows = standings.filter(row => row.groupNumber !== undefined && approvedIds.includes(row.entryId));
  const groupSizes = groups?.layout.map(group => group.length) ?? [];
  const groupsUnfinished = afterGroups ? undecidedFixtures(detail.fixtures.filter(fixture => groups.matches.some(match => match.fixtureId === fixture.id))).length : 0;
  const fromGroups = afterGroups && source === 'GROUPS';
  const maxGroups = Math.max(1, Math.min(64, Math.floor(entrants.length / 2)));
  const maxPerGroup = Math.max(1, groupSizes.length ? Math.min(...groupSizes) : 1);
  const tooFew = entrants.length < 2;
  const tooMany = isKnockout && !fromGroups && entrants.length > MAX_KNOCKOUT_ENTRANTS;

  const suggest = () => {
    setSelected(undefined); setNotice(undefined);
    if (fromGroups) {
      const { qualifiers, levelGroups } = groupQualifiers(groupRows.map(row => ({ ...row, group: row.groupNumber! })), Math.min(perGroup, maxPerGroup));
      if (qualifiers.length < 2) { setNotice('At least two entrants must go through.'); return; }
      setLayout(qualifierLayout(qualifiers));
      if (levelGroups.length) setNotice(`${levelGroups.map(groupName).join(', ')}: entrants are level on the last place that goes through. Check who is in the draw below.`);
    } else {
      const ordered = [...seeds, ...shuffled(approvedIds.filter(id => !seeds.includes(id)))];
      setLayout(isKnockout ? knockoutLayout(ordered) : groupLayout(ordered, Math.min(groupCount, maxGroups)));
    }
    setDirty(true);
  };

  const press = (slot: DrawSlot) => {
    if (!layout) return;
    setNotice(undefined);
    if (!selected) { if (layout[slot.line][slot.index] !== null) setSelected(slot); return; }
    if (selected.line !== slot.line || selected.index !== slot.index) {
      const problem = swapProblem(layout, format, selected, slot);
      if (problem) { setNotice(problem); return; }
      setLayout(swapSlots(layout, selected, slot)); setDirty(true);
    }
    setSelected(undefined);
  };
  const move = (group: number) => {
    if (!layout || !selected) return;
    setLayout(moveToGroup(layout, selected, group)); setSelected(undefined); setDirty(true);
  };

  const save = async () => {
    if (!layout) return;
    const saved = await sportCompetitionApi.saveDraw({
      competitionId: competition.id, divisionKey, format, layout, seeds: fromGroups ? [] : seeds,
      legs: isKnockout ? 1 : legs, tieMatches: isTournament ? tieMatches : undefined, expectedVersion: version.current,
    });
    version.current = saved.version; drawId.current = saved.drawId;
    setDirty(false);
  };
  const confirm = () => void run(async () => {
    if (dirty || !drawId.current) await save();
    await sportCompetitionApi.confirmDraw(drawId.current!, version.current);
    setConfirming(false);
  }, 'Could not confirm the draw');

  const issues = layout ? drawIssues({ layout, format, legs, approvedIds, isTournament, tieMatchCount: tieMatches.length, fromGroups: afterGroups }) : undefined;
  const matchCount = layout ? drawMatchCount(layout, format, legs) : 0;
  const manual = detail.fixtures.filter(fixture => fixture.divisionKey === divisionKey && fixture.status !== 'CANCELLED'
    && !detail.draws.some(item => item.matches.some(match => match.fixtureId === fixture.id))).length;
  const canDraft = ['DRAFT', 'REGISTRATION_OPEN', 'REGISTRATION_LOCKED', 'PUBLISHED', 'LIVE'].includes(competition.lifecycle);
  const registrationOpen = competition.lifecycle === 'REGISTRATION_OPEN';
  const noun = isTournament ? 'team tie' : 'match';

  if (!canDraft) return <StageNotice>Draws cannot be changed once a competition has ended.</StageNotice>;
  if (tooFew) return <StageNotice>Approve at least two entrants in this division to make a draw.</StageNotice>;

  return <>
    {afterGroups ? <Choices label="Who plays" options={[{ value: 'GROUPS', label: 'Best of each group' }, { value: 'ALL', label: 'All approved entrants' }]} selected={source} onSelect={value => setSource(value as 'GROUPS' | 'ALL')} /> : null}
    {fromGroups ? <>
      <Stepper label="Through from each group" value={Math.min(perGroup, maxPerGroup)} min={1} max={maxPerGroup} onChange={setPerGroup} />
      {groupsUnfinished ? <StageNotice>{`${groupsUnfinished} group ${groupsUnfinished === 1 ? 'match has' : 'matches have'} no result yet. Finish the groups, then suggest the knockout.`}</StageNotice> : null}
    </> : <>
      {!isKnockout ? <><Stepper label="Groups" value={Math.min(groupCount, maxGroups)} min={1} max={maxGroups} onChange={setGroupCount} />
        <Choices label="Entrants meet" options={[{ value: '1', label: 'Once' }, { value: '2', label: 'Twice' }]} selected={String(legs)} onSelect={value => { setLegs(Number(value)); setDirty(true); }} /></> : null}
      <View style={styles.block}>
        <Text variant="overline" tone="dim">Seeds (optional)</Text>
        <Text variant="caption" tone="muted">Tap the strongest entrants in order. They are kept apart{isKnockout ? ' and get any byes' : ''}. Everyone else is drawn at random.</Text>
        <View style={styles.choices}>{entrants.map(entry => {
          const seed = seeds.indexOf(entry.id) + 1;
          return <Pressable key={entry.id} accessibilityRole="button" accessibilityLabel={seed ? `${entry.displayName}, seed ${seed}` : `Seed ${entry.displayName}`} accessibilityState={{ selected: seed > 0 }}
            onPress={() => setSeeds(current => seed ? current.filter(id => id !== entry.id) : [...current, entry.id])} style={[styles.choice, seed > 0 && styles.chosen]}>
            <Text variant="caption" style={seed ? { color: colors.accent } : undefined}>{seed ? `${seed}. ` : ''}{entry.displayName}</Text></Pressable>;
        })}</View>
      </View>
    </>}
    {tooMany ? <StageNotice>{`A knockout can have up to ${MAX_KNOCKOUT_ENTRANTS} entrants. Start with groups instead.`}</StageNotice> : null}
    <Button title={layout ? 'Suggest again' : 'Suggest a draw'} variant={layout ? 'secondary' : 'primary'} disabled={tooMany || (fromGroups && groupsUnfinished > 0)} onPress={suggest} fullWidth />
    {notice ? <StageNotice>{notice}</StageNotice> : null}

    {layout ? <>
      <View style={styles.block}>
        <Text variant="h2">{isKnockout ? 'First round' : layout.length > 1 ? 'Groups' : 'Entrants'}</Text>
        <Text variant="caption" tone="muted">{selected ? `${nameOf(layout[selected.line][selected.index] ?? '')}: tap who to swap with${!isKnockout && layout.length > 1 ? ', or move to another group' : ''}.` : `${matchCount} ${matchCount === 1 ? noun : isTournament ? 'team ties' : 'matches'} in total. Tap two entrants to swap them.`}</Text>
      </View>
      {isKnockout ? Array.from({ length: layout[0].length / 2 }, (_, position) => <View key={position} style={styles.card}>
        <Text variant="overline" tone="dim">{knockoutMatchName(1, position, Math.log2(layout[0].length))}</Text>
        {[position * 2, position * 2 + 1].map(index => <Slot key={index} name={layout[0][index] === null ? undefined : nameOf(layout[0][index]!)} seed={seeds.indexOf(layout[0][index] ?? '') + 1}
          selected={selected?.index === index} onPress={() => press({ line: 0, index })} />)}
      </View>) : layout.map((group, line) => <View key={line} style={styles.card}>
        <View style={styles.row}><Text variant="overline" tone="dim" style={styles.flex}>{layout.length > 1 ? groupName(line + 1) : 'Everyone plays everyone'} · {group.length}</Text>
          {selected && selected.line !== line ? <Pressable accessibilityRole="button" accessibilityLabel={`Move to ${groupName(line + 1)}`} onPress={() => move(line)} style={styles.link}><Text variant="overline" style={{ color: colors.accent }}>Move here</Text></Pressable> : null}</View>
        {group.map((id, index) => <Slot key={id} name={nameOf(id!)} seed={seeds.indexOf(id!) + 1} selected={selected?.line === line && selected.index === index} onPress={() => press({ line, index })} />)}
      </View>)}
      {isTournament ? <View style={styles.block}><Text variant="h2">Matches in each team tie</Text>{renderTieMatches(tieMatches, matches => { setTieMatches(matches); setDirty(true); })}</View> : null}
      {issues?.blocking.map(text => <StageNotice key={text} danger>{text}</StageNotice>)}
      {issues?.warnings.map(text => <StageNotice key={text}>{text}</StageNotice>)}
      {registrationOpen ? <><StageNotice>You can prepare a draft now. Lock registration before confirming it.</StageNotice><Button title="Review registration" variant="secondary" onPress={onLifecycle} fullWidth /></> : null}
      <Button title={dirty || !drawId.current ? 'Save draft' : 'Draft saved'} variant="secondary" disabled={!dirty} loading={saving && !confirming} onPress={() => void run(save, 'Could not save the draw')} fullWidth />
      <Button title="Confirm draw" disabled={registrationOpen || Boolean(issues?.blocking.length)} onPress={() => setConfirming(true)} fullWidth />
      {draw ? <Button title="Delete draft" variant="ghost" disabled={saving} onPress={() => void run(() => sportCompetitionApi.deleteDraw(draw.id), 'Could not delete the draft')} fullWidth /> : null}
    </> : null}

    <Dialog visible={confirming} title="Confirm this draw?" close={() => setConfirming(false)} error={error}>
      <Text variant="caption" tone="muted">{isKnockout
        ? `The first matches are created now. Later rounds are filled in as winners are decided${layout?.[0].includes(null) ? ', and entrants with a bye go straight through' : ''}.`
        : `${matchCount} ${matchCount === 1 ? `${noun} is` : `${isTournament ? 'team ties' : 'matches'} are`} created in Schedule & courts.`} You can take the draw back and change it until the first point is played.</Text>
      {manual ? <StageNotice>{`${manual} ${manual === 1 ? 'fixture' : 'fixtures'} you added by hand will stay as well.`}</StageNotice> : null}
      {issues?.warnings.map(text => <StageNotice key={text}>{text}</StageNotice>)}
      <Button title="Confirm and create matches" loading={saving} onPress={confirm} fullWidth />
    </Dialog>
  </>;
}

function ConfirmedDraw({ detail, saving, error, run, draw }: Props & { draw: CloudDraw }) {
  const [reopening, setReopening] = useState(false);
  const [planning, setPlanning] = useState<CloudDrawMatch>();
  const [court, setCourt] = useState('');
  const [time, setTime] = useState('');
  const [venueId, setVenueId] = useState<string>();
  const [planError, setPlanError] = useState<string>();
  const { competition } = detail;
  const fixtures = detail.fixtures.filter(fixture => draw.matches.some(match => match.fixtureId === fixture.id));
  const played = undecidedFixtures(fixtures).length < fixtures.length || fixtures.some(fixture => [fixture, ...fixture.matches].some(item => item.scoringStatus && item.scoringStatus !== 'SCHEDULED'));
  const open = ['DRAFT', 'REGISTRATION_OPEN', 'REGISTRATION_LOCKED', 'PUBLISHED', 'LIVE'].includes(competition.lifecycle);
  const gone = drawEntrants(draw.layout).filter(id => detail.entries.find(entry => entry.id === id)?.status !== 'APPROVED').length;
  const roundCount = Math.max(...draw.matches.map(match => match.round));

  const openPlan = (match: CloudDrawMatch) => {
    setPlanError(undefined); setCourt(match.court ?? ''); setVenueId(match.venueId);
    setTime(formatZonedDateTime(match.scheduledAt, competition.timezone)); setPlanning(match);
  };
  const savePlan = () => {
    if (!planning) return;
    let scheduledAt: string | undefined;
    try { scheduledAt = parseZonedDateTime(time, competition.timezone); }
    catch (cause) { setPlanError(cause instanceof Error ? cause.message : 'Enter a valid time.'); return; }
    void run(async () => {
      await sportCompetitionApi.planDrawMatch(planning, { venueId, court, scheduledAt });
      setPlanning(undefined);
    }, 'Could not save this time');
  };
  return <>
    <StageNotice>{draw.format === 'KNOCKOUT' ? 'Winners move to the next round as soon as a result is saved. Set times for matches that are ready in Schedule & courts.' : 'These matches are in Schedule & courts. The table follows their results.'}</StageNotice>
    {gone ? <StageNotice danger>{`${gone === 1 ? '1 entrant in this draw is' : `${gone} entrants in this draw are`} no longer approved. ${played ? 'Award their matches to the opponent.' : 'Take the draw back and suggest a new one.'}`}</StageNotice> : null}
    <SportDrawView detail={detail} draw={draw} onPlan={['DRAFT', 'REGISTRATION_LOCKED', 'PUBLISHED', 'LIVE'].includes(competition.lifecycle) ? openPlan : undefined} />
    {open ? played ? <Text variant="caption" tone="muted">This draw can no longer be changed because play has started. If someone drops out, award a walkover from Schedule & courts.</Text>
      : <Button title="Take back and edit" variant="secondary" onPress={() => setReopening(true)} fullWidth /> : null}

    <Dialog visible={reopening} title="Take this draw back?" close={() => setReopening(false)} error={error}>
      <Text variant="caption" tone="muted">Its {fixtures.length} {fixtures.length === 1 ? 'match is' : 'matches are'} removed, with their times, courts, officials and lineups. The layout is kept as a draft that you can edit.</Text>
      <Button title="Take back and edit" loading={saving} onPress={() => void run(async () => { await sportCompetitionApi.reopenDraw(draw.id); setReopening(false); }, 'Could not take the draw back')} fullWidth />
    </Dialog>
    <Dialog visible={Boolean(planning)} title={planning ? knockoutMatchName(planning.round, planning.position, roundCount) : ''} close={() => setPlanning(undefined)} error={planError ?? error}>
      <Text variant="caption" tone="muted">Set this before you know who is playing. Times use {competition.timezone}.</Text>
      <TextInput value={time} onChangeText={setTime} accessibilityLabel="Date and time" placeholder="YYYY-MM-DD HH:mm" placeholderTextColor={colors.textDim} style={styles.input} />
      <TextInput value={court} onChangeText={setCourt} accessibilityLabel="Court" placeholder="Court" placeholderTextColor={colors.textDim} style={styles.input} />
      {detail.venues.length ? <Choices label="Venue" options={detail.venues.map(venue => ({ value: venue.id, label: venue.name }))} selected={venueId} onSelect={value => setVenueId(value === venueId ? undefined : value)} /> : null}
      <Button title="Save time and court" loading={saving} onPress={savePlan} fullWidth />
    </Dialog>
  </>;
}

function Slot({ name, seed, selected, onPress }: { name?: string; seed: number; selected: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={name ?? 'Bye'} accessibilityState={{ selected }} onPress={onPress} style={[styles.slot, selected && styles.chosen]}>
    <Text variant="bodyStrong" numberOfLines={1} tone={name ? undefined : 'muted'} style={[styles.flex, selected && { color: colors.accent }]}>{name ?? 'Bye'}</Text>
    {name && seed ? <Text variant="overline" tone="dim">Seed {seed}</Text> : null}
  </Pressable>;
}

function Choices({ label, options, selected, onSelect }: { label: string; options: readonly { value: string; label: string }[]; selected?: string; onSelect: (value: string) => void }) {
  return <View style={styles.block}><Text variant="overline" tone="dim">{label}</Text><View style={styles.choices}>{options.map(option => <Pressable key={option.value} accessibilityRole="radio" accessibilityState={{ selected: selected === option.value }} onPress={() => onSelect(option.value)} style={[styles.choice, selected === option.value && styles.chosen]}><Text variant="caption" style={selected === option.value ? { color: colors.accent } : undefined}>{option.label}</Text></Pressable>)}</View></View>;
}

function Stepper({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (value: number) => void }) {
  const button = (next: number, symbol: string, name: string) => <Pressable accessibilityRole="button" accessibilityLabel={`${name} ${label.toLowerCase()}`} accessibilityState={{ disabled: next < min || next > max }} disabled={next < min || next > max} onPress={() => onChange(next)} style={[styles.step, (next < min || next > max) && { opacity: 0.4 }]}><Text variant="h2">{symbol}</Text></Pressable>;
  return <View style={styles.row}><Text variant="bodyStrong" style={styles.flex}>{label}</Text>{button(value - 1, '−', 'Fewer')}<Text variant="h2" accessibilityLabel={`${label}: ${value}`} style={styles.stepValue}>{value}</Text>{button(value + 1, '+', 'More')}</View>;
}

function Dialog({ visible, title, close, error, children }: { visible: boolean; title: string; close: () => void; error?: string; children: React.ReactNode }) {
  return <Modal visible={visible} transparent animationType="fade" onRequestClose={close}><View style={styles.overlay}><View style={styles.dialog}><ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.dialogContent}>
    {error ? <StageNotice danger>{error}</StageNotice> : null}<Text variant="h2">{title}</Text>{children}<Button title="Go back" variant="secondary" onPress={close} fullWidth />
  </ScrollView></View></View></Modal>;
}

const styles = StyleSheet.create({
  stack: { gap: 18 }, block: { gap: 8 }, flex: { flex: 1, minWidth: 0 }, row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  choice: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: radius.pill },
  chosen: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  card: { padding: spacing.sm, gap: 8, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface },
  slot: { minHeight: 44, paddingHorizontal: spacing.sm, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm, backgroundColor: colors.surfaceElevated },
  link: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.sm },
  step: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.border, borderRadius: radius.md }, stepValue: { minWidth: 32, textAlign: 'center' },
  overlay: { flex: 1, padding: spacing.lg, backgroundColor: 'rgba(0,0,0,0.72)', justifyContent: 'center', alignItems: 'center' },
  dialog: { width: '100%', maxWidth: 560, maxHeight: '88%', padding: spacing.lg, borderWidth: 1, borderColor: colors.border, borderRadius: radius.xl, backgroundColor: colors.surface }, dialogContent: { gap: 12 },
  input: { minHeight: 50, paddingHorizontal: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, color: colors.text, fontSize: 13, fontFamily: 'Inter_400Regular' },
});
