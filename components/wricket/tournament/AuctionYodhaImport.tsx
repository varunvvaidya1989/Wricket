import { useRouter } from 'expo-router';
import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { SportStageLoader } from '@/components/ui/SportStageLoader';
import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { DesignIcon } from '@/components/wricket/ui/DesignIcon';
import { StateNotice } from '@/components/wricket/ui/StateNotice';
import { Text } from '@/components/wricket/ui/Text';
import {
  AuctionImportError, auctionYodhaImportApi as api, type AuctionChoices, type AuctionImportResult, type AuctionPlayer, type AuctionPlayerStatus,
  type AuctionPreview, type AuctionSummary,
} from '@/lib/supabase/auctionYodhaImportApi';
import { supabaseErrorMessage } from '@/lib/supabase/errorMessage';
import { PLAYING_ROLE_LABELS } from '@/lib/supabase/tournamentRegistrationApi';
import type { PlayerRole } from '@/lib/wricket/domain/types';
import { colors } from '@/lib/wricket/presentation/design';
import { Input, RolePicker } from './RegistrationFields';

const STATUS_TEXT: Record<AuctionPlayerStatus, string> = {
  NEW: 'New player',
  ASSIGN: 'Already registered. Will be added to this team',
  MOVE: 'Moves here',
  UNCHANGED: 'Already in this team',
  INVALID_NAME: 'Needs a name between 2 and 80 characters',
  INVALID_ROLE: 'Needs a playing role',
  INVALID_PHONE: 'Needs a valid phone number',
  INVALID_EMAIL: 'Needs a valid email, or leave it blank',
  EDITED_HERE: 'Changed in SportStage. Your change is kept',
  TEAM_PLAYED: 'Not changed, because the team has already played',
  BACKED_OUT: 'Backed out. Use Replace or Reinstate in Registrations',
  NOT_APPROVED: 'Registered but not approved. Approve in Registrations first',
  DUPLICATE: 'Same name and phone as another player',
  EXCLUDED: 'Left out',
};
const needsDetails = (status: AuctionPlayerStatus) => status.startsWith('INVALID_');
const isSaved = (status: AuctionPlayerStatus) => ['NEW', 'ASSIGN', 'MOVE'].includes(status);
const players = (count: number) => `${count} player${count === 1 ? '' : 's'}`;
const NO_CHOICES: AuctionChoices = { teams: {}, players: {} };
interface Failure { title: string; detail: string; needsPhone: boolean }
const failure = (title: string, cause: unknown): Failure => ({
  title, detail: supabaseErrorMessage(cause, 'Something went wrong. Try again.'),
  needsPhone: cause instanceof AuctionImportError && cause.code === 'CONTACT_REQUIRED',
});

export function AuctionYodhaImport({ tournamentId }: { tournamentId: string }) {
  const router = useRouter();
  const [attempt, setAttempt] = useState(0);
  const [list, setList] = useState<{ linked: boolean; auctions: AuctionSummary[] }>();
  const [auctionId, setAuctionId] = useState<string>();
  const [preview, setPreview] = useState<AuctionPreview>();
  const [choices, setChoices] = useState(NO_CHOICES);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<Failure>();
  const [result, setResult] = useState<AuctionImportResult>();

  useEffect(() => {
    let active = true;
    api.list(tournamentId).then(value => { if (active) setList(value); },
      cause => { if (active) setError(failure('Auctions not loaded', cause)); });
    return () => { active = false; };
  }, [tournamentId, attempt]);

  const run = async (task: string, title: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(task); setError(undefined);
    try { await action(); } catch (cause) { setError(failure(title, cause)); } finally { setBusy(undefined); }
  };
  // The server checks every change, so the preview always shows what an import would do.
  const check = (auction: string, next: AuctionChoices) => run(auction, 'Squads not checked', async () => {
    setPreview(await api.preview(tournamentId, auction, next));
    setAuctionId(auction); setChoices(next);
  });
  const matchTeam = (team: string, target: string | undefined) => {
    const teams = { ...choices.teams };
    if (target) teams[team] = target; else delete teams[team];
    if (auctionId) void check(auctionId, { ...choices, teams });
  };
  const changePlayer = (id: string, change: AuctionChoices['players'][string]) => {
    if (auctionId) void check(auctionId, { ...choices, players: { ...choices.players, [id]: { ...choices.players[id], ...change } } });
  };
  const importSquads = (auction: string, version: number) => run('import', 'Squads not imported', async () => {
    setResult(await api.import(tournamentId, auction, version, choices));
  });
  const backToList = () => { setPreview(undefined); setAuctionId(undefined); setChoices(NO_CHOICES); setError(undefined); };

  if (result) return <View style={styles.page}>
    <Heading overline="IMPORT COMPLETE" title={result.imported + result.assigned + result.moved ? 'Squads are in SportStage.' : 'No changes were needed.'}
      detail={[
        result.teamsCreated ? `${result.teamsCreated} team${result.teamsCreated === 1 ? '' : 's'} created` : '',
        result.imported ? `${players(result.imported)} added` : '', result.assigned ? `${players(result.assigned)} assigned` : '',
        result.moved ? `${players(result.moved)} moved` : '', result.unchanged ? `${players(result.unchanged)} unchanged` : '',
      ].filter(Boolean).join(' · ')} />
    {result.skipped.length ? <Card style={styles.card}>
      <Text variant="h3">{players(result.skipped.length)} not imported</Text>
      {result.skipped.map(item => <View key={item.id} style={styles.row}><PlayerText name={item.name} detail={STATUS_TEXT[item.reason]} /></View>)}
    </Card> : null}
    <Button title="View registrations" onPress={() => router.canGoBack() ? router.back()
      : router.replace({ pathname: '/wricket/tournament/[id]', params: { id: tournamentId, tab: 'settings' } })} />
  </View>;

  if (!preview || !auctionId) return <View style={styles.page}>
    <Heading overline="AUCTIONYODHA" title="Bring in your auction squads."
      detail="Shows completed auctions you organise on AuctionYodha. We find your account with your verified SportStage phone number." />
    {error ? <StateNotice error title={error.title} detail={error.detail}
      action={list ? undefined : { label: 'Try again', onPress: () => { setError(undefined); setAttempt(value => value + 1); } }} /> : null}
    {error?.needsPhone ? <Button title="Verify phone number" onPress={() => router.push('/login-methods')} /> : null}
    {!list ? error ? null : <SportStageLoader variant="section" message="Finding your auctions" detail="Checking AuctionYodha" />
      : !list.auctions.length ? <StateNotice title="No completed auctions" detail="Auctions appear here once they are completed and your AuctionYodha account organises or manages the tournament." /> : null}
    {list?.auctions.map(auction => <Card key={auction.auctionId} style={styles.card}>
      <Text variant="h3">{auction.tournamentName}</Text>
      <Text variant="caption" tone="muted">{[auction.auctionName, `${auction.teamCount} teams`, auction.date, auction.venue].filter(Boolean).join(' · ')}</Text>
      {auction.importedElsewhere ? <Text variant="caption" tone="accent">Already imported into another SportStage tournament</Text>
        : <Button title={list.linked ? 'Check for changes' : 'Review squads'} accessibilityLabel={`Review squads, ${auction.tournamentName}, ${auction.auctionName}`}
          loading={busy === auction.auctionId} disabled={Boolean(busy)} onPress={() => void check(auction.auctionId, NO_CHOICES)} />}
    </Card>)}
  </View>;

  const count = (test: (status: AuctionPlayerStatus) => boolean) => preview.players.filter(player => test(player.status)).length;
  const saving = count(isSaved);
  const missing = count(needsDetails);
  const newTeams = preview.teams.filter(team => !team.linkedTeamId).length;
  return <View style={styles.page}>
    <Heading overline="CHECK THE SQUADS" title={preview.tournamentName} detail="Nothing is saved until you import." />
    {error ? <StateNotice error title={error.title} detail={error.detail} /> : null}
    {preview.blockers.map(blocker => <StateNotice key={blocker} error title="Fix this before importing" detail={blocker} />)}
    {missing ? <StateNotice title={`${players(missing)} need${missing === 1 ? 's' : ''} details`} detail="Add them below, or import now and add these players later." /> : null}
    {preview.teams.map(team => <TeamCard key={team.id} team={team} available={preview.availableTeams} members={preview.players.filter(player => player.teamId === team.id)}
      taken={Object.entries(choices.teams).filter(([id]) => id !== team.id).map(([, target]) => target)} disabled={Boolean(busy)} onMatch={matchTeam} onChange={changePlayer} />)}
    {preview.removed.length ? <Card style={styles.card}>
      <Text variant="h3">No longer in an AuctionYodha squad</Text>
      <Text variant="caption" tone="muted">These players stay in SportStage. Mark them as backed out in Registrations if they have left.</Text>
      {preview.removed.map(item => <View key={`${item.team}|${item.name}`} style={styles.row}><PlayerText name={item.name} detail={item.team} /></View>)}
    </Card> : null}
    <Button title={saving ? `Import ${players(saving)}` : newTeams ? `Import ${newTeams} team${newTeams === 1 ? '' : 's'}` : 'Nothing new to import'} loading={busy === 'import'}
      disabled={Boolean(busy) || Boolean(preview.blockers.length) || (!saving && !newTeams)} onPress={() => void importSquads(auctionId, preview.squadVersion)} />
    <Button title="Check again" variant="secondary" loading={busy === auctionId} disabled={Boolean(busy)} onPress={() => void check(auctionId, choices)} />
    <Button title="Choose another auction" variant="ghost" disabled={Boolean(busy)} onPress={backToList} />
  </View>;
}

function Heading({ overline, title, detail }: { overline: string; title: string; detail: string }) {
  return <View>
    <Text variant="overline" tone="muted">{overline}</Text>
    <Text variant="h1" style={{ marginTop: 8 }}>{title}</Text>
    {detail ? <Text tone="muted" style={{ marginTop: 8 }}>{detail}</Text> : null}
  </View>;
}

function PlayerText({ name, detail, children }: { name: string; detail: string; children?: React.ReactNode }) {
  return <View style={{ flex: 1 }}>
    <Text variant="bodyStrong">{name || 'No name'}</Text>
    <Text variant="caption" tone="muted">{detail}</Text>
    {children}
  </View>;
}

function TeamCard({ team, available, taken, members, disabled, onMatch, onChange }: {
  team: AuctionPreview['teams'][number]; available: AuctionPreview['availableTeams']; taken: string[]; members: AuctionPlayer[]; disabled: boolean;
  onMatch: (team: string, target: string | undefined) => void; onChange: (id: string, change: AuctionChoices['players'][string]) => void;
}) {
  const options = available.filter(option => !taken.includes(option.id));
  const sameName = options.some(option => option.name.trim().toLowerCase() === team.name.trim().toLowerCase());
  return <Card style={styles.card}>
    <Text variant="h3">{team.name}</Text>
    <Text variant="caption" tone="muted">{players(members.length)}{team.linkedTeamId ? ' · Already in SportStage' : ''}</Text>
    {!team.linkedTeamId && options.length ? <>
      {sameName && !team.targetTeamId ? <Text variant="caption" tone="accent">You already have a team with this name. Choose it here, or keep New team.</Text> : null}
      <View accessibilityRole="radiogroup" accessibilityLabel={`SportStage team for ${team.name}`} style={styles.chips}>
        {[{ id: undefined, name: 'New team' }, ...options].map(option => {
          const selected = (team.targetTeamId ?? undefined) === option.id;
          return <Pressable key={option.id ?? 'new'} accessibilityRole="radio" accessibilityLabel={option.name} aria-checked={selected}
            accessibilityState={{ checked: selected, disabled }} disabled={disabled} onPress={() => onMatch(team.id, option.id)} style={[styles.chip, selected && styles.chipSelected]}>
            <Text variant="caption" tone={selected ? 'accent' : 'muted'}>{option.name}</Text>
          </Pressable>;
        })}
      </View>
    </> : null}
    {members.map(player => <PlayerRow key={player.id} player={player} disabled={disabled} onChange={onChange} />)}
  </Card>;
}

function PlayerRow({ player, disabled, onChange }: { player: AuctionPlayer; disabled: boolean; onChange: (id: string, change: AuctionChoices['players'][string]) => void }) {
  const [editing, setEditing] = useState(false);
  const { status } = player;
  const included = isSaved(status);
  const invalid = needsDetails(status);
  const labels = [player.isCaptain ? 'Captain' : '', player.isIcon ? 'Icon' : ''].filter(Boolean).join(', ');
  const details = [player.role ? PLAYING_ROLE_LABELS[player.role] : '', player.phone, player.email].filter(Boolean).join(' · ');
  const note = status === 'MOVE' && player.currentTeam ? `Moves here from ${player.currentTeam}`
    : status === 'EDITED_HERE' && player.currentTeam ? `In ${player.currentTeam} in SportStage. Your change is kept` : STATUS_TEXT[status];
  return <View style={styles.player}>
    <View style={styles.line}>
      {included || status === 'EXCLUDED' ? <Pressable accessibilityRole="checkbox" accessibilityLabel={`Import ${player.name}`} aria-checked={included}
        accessibilityState={{ checked: included, disabled }} disabled={disabled} hitSlop={11} onPress={() => onChange(player.id, { excluded: included })}
        style={[styles.box, included && styles.boxChecked]}>{included ? <DesignIcon name="check" size={14} color={colors.accentInk} /> : null}</Pressable> : null}
      <PlayerText name={labels ? `${player.name} (${labels})` : player.name} detail={details || 'No details'}>
        <Text variant="caption" tone={invalid || status === 'MOVE' ? 'accent' : 'dim'}>{note}</Text>
      </PlayerText>
      {invalid && !editing ? <Button title="Add details" accessibilityLabel={`Add details for ${player.name}`} size="sm" variant="secondary" disabled={disabled} onPress={() => setEditing(true)} /> : null}
    </View>
    {invalid && editing ? <PlayerDetails player={player} disabled={disabled} onCancel={() => setEditing(false)}
      onSave={change => onChange(player.id, change)} onExclude={() => onChange(player.id, { excluded: true })} /> : null}
  </View>;
}

function PlayerDetails({ player, disabled, onSave, onExclude, onCancel }: {
  player: AuctionPlayer; disabled: boolean; onSave: (change: AuctionChoices['players'][string]) => void; onExclude: () => void; onCancel: () => void;
}) {
  const [name, setName] = useState(player.name);
  const [role, setRole] = useState<PlayerRole | undefined>(player.role || undefined);
  const [phone, setPhone] = useState(player.phone);
  const [email, setEmail] = useState(player.email);
  return <View style={{ gap: 12 }}>
    <Input label="Player name" value={name} onChangeText={setName} maxLength={80} editable={!disabled} />
    <RolePicker value={role as PlayerRole} onChange={setRole} disabled={disabled} />
    <Input label="Phone number" value={phone} onChangeText={setPhone} keyboardType="phone-pad" maxLength={20} editable={!disabled} />
    <Input label="Email (optional)" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" maxLength={254} editable={!disabled} />
    <View style={styles.chips}>
      <Button title="Save details" size="sm" disabled={disabled || !role} onPress={() => onSave({ name, role, phone, email })} />
      <Button title="Leave out" size="sm" variant="secondary" disabled={disabled} onPress={onExclude} />
      <Button title="Cancel" size="sm" variant="ghost" disabled={disabled} onPress={onCancel} />
    </View>
  </View>;
}

const styles = StyleSheet.create({
  page: { gap: 18 },
  card: { gap: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  chip: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, borderRadius: 9, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  chipSelected: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingVertical: 10, borderBottomWidth: 1, borderColor: colors.border },
  player: { gap: 12, paddingVertical: 10, borderTopWidth: 1, borderColor: colors.border },
  line: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  box: { width: 22, height: 22, borderRadius: 6, borderWidth: 1, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  boxChecked: { borderColor: colors.accent, backgroundColor: colors.accent },
});
