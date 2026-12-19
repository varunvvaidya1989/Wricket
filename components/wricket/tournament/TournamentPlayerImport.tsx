import { useRouter } from 'expo-router';
import React, { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { DesignIcon } from '@/components/wricket/ui/DesignIcon';
import { StateNotice } from '@/components/wricket/ui/StateNotice';
import { Text } from '@/components/wricket/ui/Text';
import { supabaseErrorMessage } from '@/lib/supabase/errorMessage';
import { tournamentImportApi, type ImportResult } from '@/lib/supabase/tournamentImportApi';
import { PLAYING_ROLE_LABELS } from '@/lib/supabase/tournamentRegistrationApi';
import { colors } from '@/lib/wricket/presentation/design';
import { pickImportFile, saveWorkbook } from '@/lib/wricket/registrationImport/fileIo';
import { templateFileName } from '@/lib/wricket/registrationImport/fileName';
import type { ImportFile, ImportPreview, ReadyRow, SkippedRow } from '@/lib/wricket/registrationImport/types';
import { IMPORT_ISSUE_MESSAGES, IMPORT_WARNING_MESSAGES, validateImportRows } from '@/lib/wricket/registrationImport/validate';
import { buildTemplateWorkbook, readImportFile } from '@/lib/wricket/registrationImport/workbook';

type Tab = keyof ImportPreview;
const TABS: { key: Tab; label: string }[] = [
  { key: 'ready', label: 'Ready' },
  { key: 'errors', label: 'Needs fixing' },
  { key: 'duplicateInFile', label: 'Repeated' },
  { key: 'alreadyRegistered', label: 'Already registered' },
  { key: 'backedOut', label: 'Backed out' },
];
const PAGE_SIZE = 50;
const players = (count: number) => `${count} player${count === 1 ? '' : 's'}`;

interface LoadedFile { name: string; file: ImportFile; preview: ImportPreview }

export function TournamentPlayerImport({ tournamentId }: { tournamentId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState<'template' | 'file' | 'import'>();
  const [error, setError] = useState<{ title: string; detail: string }>();
  const [loaded, setLoaded] = useState<LoadedFile>();
  const [excluded, setExcluded] = useState<ReadonlySet<number>>(new Set());
  const [result, setResult] = useState<ImportResult>();

  const run = async (task: 'template' | 'file' | 'import', title: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(task); setError(undefined);
    try { await action(); }
    catch (cause) { setError({ title, detail: supabaseErrorMessage(cause, 'Something went wrong. Try again.') }); }
    finally { setBusy(undefined); }
  };
  const downloadTemplate = () => run('template', 'Template not saved', async () => {
    const data = await tournamentImportApi.template(tournamentId);
    await saveWorkbook(await buildTemplateWorkbook(data), templateFileName(data.tournament.name));
  });
  const chooseFile = () => run('file', 'File not read', async () => {
    const picked = await pickImportFile();
    if (!picked) return;
    setLoaded(undefined); setResult(undefined); setExcluded(new Set());
    const file = await readImportFile(picked.bytes, picked.name);
    const preview = validateImportRows(file.rows, await tournamentImportApi.existing(tournamentId));
    setLoaded({ name: picked.name, file, preview });
  });
  const importPlayers = ({ name, file, preview }: LoadedFile) => run('import', 'Players not imported', async () => {
    const chosen = preview.ready.map(row => row.player).filter(player => !excluded.has(player.row));
    setResult(await tournamentImportApi.importPlayers(tournamentId, file, name, chosen));
  });
  const toggle = (row: number) => setExcluded(current => {
    const next = new Set(current);
    if (!next.delete(row)) next.add(row);
    return next;
  });

  if (loaded && result) {
    const names = new Map(loaded.preview.ready.map(({ player }) => [player.row, player.name]));
    return <View style={styles.page}>
      <Heading overline="IMPORT COMPLETE" title={`${players(result.imported)} imported.`}
        detail={result.imported ? 'They are approved and in the player pool. Assign teams from Registrations.' : 'No new players were added.'} />
      {result.skipped.length ? <Card style={styles.card}>
        <Text variant="h3">{players(result.skipped.length)} skipped</Text>
        {result.skipped.map(item => <IssueRow key={item.row} row={{ ...item, name: names.get(item.row) ?? '' }} />)}
      </Card> : null}
      <Button title="View registrations" onPress={() => router.canGoBack() ? router.back()
        : router.replace({ pathname: '/wricket/tournament/[id]', params: { id: tournamentId, tab: 'settings' } })} />
      <Button title="Import another file" variant="secondary" onPress={() => { setLoaded(undefined); setResult(undefined); }} />
    </View>;
  }

  const wrongTournament = loaded?.file.source === 'TEMPLATE' && loaded.file.templateTournamentId !== tournamentId.toLowerCase();
  const chosenCount = loaded ? loaded.preview.ready.filter(({ player }) => !excluded.has(player.row)).length : 0;
  return <View style={styles.page}>
    <Heading overline="EXCEL IMPORT" title={loaded ? 'Check the players.' : 'Add players in one go.'}
      detail={loaded ? loaded.name : 'Nothing is saved until you review the list and import it.'} />
    {error ? <StateNotice error title={error.title} detail={error.detail} /> : null}
    {!loaded ? <>
      <Card style={styles.card}>
        <Text variant="h3">SportStage template</Text>
        <Text variant="caption" tone="muted">Has your tournament details and registered players filled in. Add new players below them.</Text>
        <Button title="Download template" variant="secondary" loading={busy === 'template'} disabled={Boolean(busy)} onPress={() => void downloadTemplate()} />
      </Card>
      <Card style={styles.card}>
        <Text variant="h3">Your Excel file</Text>
        <Text variant="caption" tone="muted">Use the filled template, or any .xlsx or .csv with the columns Name, Skill, Phone and, if you have it, Email. Up to 500 new players.</Text>
        <Button title="Choose file" loading={busy === 'file'} disabled={Boolean(busy)} onPress={() => void chooseFile()} />
      </Card>
    </> : <>
      {wrongTournament ? <StateNotice error title="Template for another tournament" detail="Download the template from this tournament, then copy your new players into it." /> : <>
        {loaded.file.templateIdMissing ? <StateNotice title="Tournament check skipped" detail="This looks like a SportStage template, but its tournament ID is missing. Make sure it is the right file." /> : null}
        <PreviewRows key={loaded.name} preview={loaded.preview} excluded={excluded} disabled={Boolean(busy)} onToggle={toggle} />
        <Button title={chosenCount ? `Import ${players(chosenCount)}` : 'No players to import'} loading={busy === 'import'} disabled={Boolean(busy) || !chosenCount} onPress={() => void importPlayers(loaded)} />
      </>}
      <Button title="Choose another file" variant="secondary" loading={busy === 'file'} disabled={Boolean(busy)} onPress={() => void chooseFile()} />
    </>}
  </View>;
}

function Heading({ overline, title, detail }: { overline: string; title: string; detail: string }) {
  return <View>
    <Text variant="overline" tone="muted">{overline}</Text>
    <Text variant="h1" style={{ marginTop: 8 }}>{title}</Text>
    <Text tone="muted" style={{ marginTop: 8 }}>{detail}</Text>
  </View>;
}

function PreviewRows({ preview, excluded, disabled, onToggle }: { preview: ImportPreview; excluded: ReadonlySet<number>; disabled: boolean; onToggle: (row: number) => void }) {
  const tabs = TABS.filter(tab => tab.key === 'ready' || preview[tab.key].length);
  const [selected, setSelected] = useState<Tab>(() => preview.ready.length ? 'ready' : tabs[1]?.key ?? 'ready');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const total = preview[selected].length;
  return <View style={{ gap: 12 }}>
    <View accessibilityRole="radiogroup" accessibilityLabel="Show rows" style={styles.tabs}>
      {tabs.map(({ key, label }) => <Pressable key={key} accessibilityRole="radio" accessibilityLabel={`${label}, ${preview[key].length}`}
        aria-checked={selected === key} accessibilityState={{ checked: selected === key }} onPress={() => { setSelected(key); setLimit(PAGE_SIZE); }}
        style={[styles.tab, selected === key && styles.tabSelected]}>
        <Text variant="caption" tone={selected === key ? 'accent' : 'muted'}>{label} · {preview[key].length}</Text>
      </Pressable>)}
    </View>
    {!total ? <Text tone="muted">No new players in this file.</Text> : null}
    {selected === 'ready'
      ? preview.ready.slice(0, limit).map(row => <ReadyPlayer key={row.player.row} row={row} included={!excluded.has(row.player.row)} disabled={disabled} onToggle={onToggle} />)
      : preview[selected].slice(0, limit).map(row => <IssueRow key={row.row} row={row} />)}
    {total > limit ? <Button title={`Show more (${total - limit} left)`} variant="ghost" size="sm" onPress={() => setLimit(value => value + PAGE_SIZE)} /> : null}
  </View>;
}

function ReadyPlayer({ row: { player, warnings }, included, disabled, onToggle }: { row: ReadyRow; included: boolean; disabled: boolean; onToggle: (row: number) => void }) {
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={`Import ${player.name}, row ${player.row}`} aria-checked={included}
    accessibilityState={{ checked: included, disabled }} disabled={disabled} onPress={() => onToggle(player.row)} style={styles.row}>
    <View style={[styles.box, included && styles.boxChecked]}>{included ? <DesignIcon name="check" size={14} color={colors.accentInk} /> : null}</View>
    <View style={{ flex: 1, opacity: included ? 1 : 0.55 }}>
      <Text variant="bodyStrong">{player.name}</Text>
      <Text variant="caption" tone="muted">{PLAYING_ROLE_LABELS[player.role]} · {player.phone}{player.email ? ` · ${player.email}` : ''}</Text>
      {warnings.map(warning => <Text key={warning} variant="caption" tone="accent">Check: {IMPORT_WARNING_MESSAGES[warning]}</Text>)}
    </View>
    <Text variant="caption" tone="dim">Row {player.row}</Text>
  </Pressable>;
}

function IssueRow({ row }: { row: SkippedRow }) {
  return <View style={styles.row}>
    <View style={{ flex: 1 }}>
      <Text variant="bodyStrong">{row.name || 'No name'}</Text>
      <Text variant="caption" tone="muted">{IMPORT_ISSUE_MESSAGES[row.reason] ?? 'Could not be imported'}</Text>
    </View>
    <Text variant="caption" tone="dim">Row {row.row}</Text>
  </View>;
}

const styles = StyleSheet.create({
  page: { gap: 18 },
  card: { gap: 12 },
  tabs: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  tab: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, borderRadius: 9, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  tabSelected: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingVertical: 10, borderBottomWidth: 1, borderColor: colors.border },
  box: { width: 22, height: 22, borderRadius: 6, borderWidth: 1, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  boxChecked: { borderColor: colors.accent, backgroundColor: colors.accent },
});
