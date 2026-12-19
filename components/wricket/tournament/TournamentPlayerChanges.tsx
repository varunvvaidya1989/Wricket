import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { StateNotice } from '@/components/wricket/ui/StateNotice';
import { Text } from '@/components/wricket/ui/Text';
import { tournamentPlayerChangesApi as api, type PlayerChangeDetails, type PlayerDetails } from '@/lib/supabase/tournamentPlayerChangesApi';
import type { PlayerAllocation } from '@/lib/supabase/tournamentParticipationApi';
import { PLAYING_ROLE_LABELS, type PlayerRegistration } from '@/lib/supabase/tournamentRegistrationApi';
import { backoutState, checkPlayerForm, replacementCandidates, type PlayerFormValues } from '@/lib/wricket/registrationImport/playerChanges';
import { Input, RolePicker } from './RegistrationFields';

const MAX_CHOICES = 20;
const message = (cause: unknown) => cause instanceof Error ? cause.message : 'Could not update this player. Try again.';
const nameOf = (row?: PlayerRegistration) => row?.players?.display_name ?? 'Player';

export interface PlayerChanges { rows: PlayerChangeDetails[]; ready: boolean; error?: string; retry: () => void }

/** Reloads whenever the registrations list reloads. */
export function usePlayerChanges(tournamentId: string, enabled: boolean, registrations: PlayerRegistration[]): PlayerChanges {
  const [state, setState] = useState<{ rows: PlayerChangeDetails[]; ready: boolean; error?: string }>({ rows: [], ready: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    void attempt; // Restart the request when the user retries.
    if (!enabled || !registrations.length) return;
    let active = true;
    void api.details(tournamentId).then(rows => { if (active) setState({ rows, ready: true }); })
      .catch(cause => { if (active) setState({ rows: [], ready: false, error: message(cause) }); });
    return () => { active = false; };
  }, [tournamentId, enabled, registrations, attempt]);
  return { ...state, retry: useCallback(() => setAttempt(value => value + 1), []) };
}

function useChange(onChanged: () => Promise<void>) {
  const gate = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (action: () => Promise<unknown>, onSaved: () => void) => {
    if (gate.current) return;
    gate.current = true; setBusy(true); setError(undefined);
    try { await action(); onSaved(); await onChanged(); }
    catch (cause) { setError(message(cause)); }
    finally { gate.current = false; setBusy(false); }
  };
  return { busy, error, setError, run };
}

function PlayerForm({ initial, submitLabel, busy, onSubmit, onCancel }: {
  initial: PlayerFormValues; submitLabel: string; busy: boolean; onSubmit: (player: PlayerDetails) => void; onCancel: () => void;
}) {
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<string>();
  const patch = (value: Partial<PlayerFormValues>) => { setError(undefined); setValues(current => ({ ...current, ...value })); };
  return <View style={styles.stack}>
    <Input label="Player name" value={values.name} onChangeText={name => patch({ name })} maxLength={80} editable={!busy} />
    <Text variant="overline" tone="muted">PLAYING ROLE</Text>
    <RolePicker value={values.role} onChange={role => patch({ role })} disabled={busy} />
    <Input label="Phone number" value={values.phone} onChangeText={phone => patch({ phone })} keyboardType="phone-pad" maxLength={40} editable={!busy} placeholder="+91 98765 43210" />
    <Input label="Email (optional)" value={values.email} onChangeText={email => patch({ email })} keyboardType="email-address" autoCapitalize="none" maxLength={254} editable={!busy} />
    {error ? <Text variant="caption" accessibilityRole="alert">{error}.</Text> : null}
    <Button title={submitLabel} loading={busy} onPress={() => {
      const result = checkPlayerForm(values);
      if ('error' in result) setError(result.error); else onSubmit(result.player);
    }} />
    <Button title="Cancel" variant="ghost" disabled={busy} onPress={onCancel} />
  </View>;
}

/** Edit and backout actions for one approved player. */
export function PlayerChangeActions({ registration, teamName, changes, onChanged }: {
  registration: PlayerRegistration; teamName?: string; changes: PlayerChanges; onChanged: () => Promise<void>;
}) {
  const [open, setOpen] = useState<'EDIT' | 'BACKOUT'>();
  const [reason, setReason] = useState('');
  const { busy, error, setError, run } = useChange(onChanged);
  const details = changes.rows.find(row => row.id === registration.id);
  const name = nameOf(registration);
  const close = () => { setOpen(undefined); setError(undefined); setReason(''); };
  if (!details) return null;
  return <View style={styles.stack}>
    {error ? <StateNotice error title="Player not updated" detail={error} /> : null}
    {open === 'EDIT' ? <PlayerForm submitLabel={`Save ${name}`} busy={busy} onCancel={close}
      initial={{ name, role: registration.playing_role, phone: registration.contact_phone, email: details.contact_email ?? '' }}
      onSubmit={player => void run(() => api.update(registration.id, player), close)} />
      : open === 'BACKOUT' ? <>
        <Text variant="caption">{teamName
          ? `${name} leaves ${teamName}. Their place stays vacant until you replace or reinstate them.`
          : `${name} leaves the player pool. You can reinstate them later.`}</Text>
        <Input label="Reason (optional, not shown to players)" value={reason} onChangeText={setReason} maxLength={300} editable={!busy} />
        <View style={styles.actions}>
          <Button title="Confirm backout" accessibilityLabel={`Confirm backout for ${name}`} variant="danger" size="sm" loading={busy} onPress={() => void run(() => api.backOut(registration.id, reason), close)} />
          <Button title="Keep player" variant="ghost" size="sm" disabled={busy} onPress={close} />
        </View>
      </> : <View style={styles.actions}>
        {details.source === 'IMPORT' && !registration.account_id ? <Button title="Edit details" accessibilityLabel={`Edit details for ${name}`} variant="ghost" size="sm" onPress={() => setOpen('EDIT')} /> : null}
        <Button title="Mark backed out" accessibilityLabel={`Mark ${name} backed out`} variant="ghost" size="sm" onPress={() => setOpen('BACKOUT')} />
      </View>}
  </View>;
}

export function BackedOutPlayers({ registrations, allocations, teams, changes, onChanged }: {
  registrations: PlayerRegistration[]; allocations: PlayerAllocation[]; teams: { id: string; name: string }[];
  changes: PlayerChanges; onChanged: () => Promise<void>;
}) {
  const backedOut = registrations.filter(row => row.status === 'BACKED_OUT');
  if (changes.error) return <StateNotice error title="Player changes unavailable" detail={changes.error} action={{ label: 'Try again', onPress: changes.retry }} />;
  if (!changes.ready || !backedOut.length) return null;
  const candidates = replacementCandidates(registrations, changes.rows, allocations);
  return <Card style={styles.stack}>
    <Text variant="overline" tone="muted">BACKOUTS · {backedOut.length}</Text>
    <Text variant="h2">Fill the gaps.</Text>
    <Text variant="caption" tone="muted">Replace players until their team starts its first match.</Text>
    {backedOut.map(row => <BackedOutPlayer key={row.id} registration={row} registrations={registrations} allocations={allocations}
      teams={teams} changes={changes} candidates={candidates} onChanged={onChanged} />)}
  </Card>;
}

function BackedOutPlayer({ registration, registrations, allocations, teams, changes, candidates, onChanged }: {
  registration: PlayerRegistration; registrations: PlayerRegistration[]; allocations: PlayerAllocation[]; teams: { id: string; name: string }[];
  changes: PlayerChanges; candidates: PlayerRegistration[]; onChanged: () => Promise<void>;
}) {
  const [open, setOpen] = useState<'POOL' | 'NEW'>();
  const [search, setSearch] = useState('');
  const [chosenId, setChosenId] = useState<string>();
  const { busy, error, setError, run } = useChange(onChanged);
  const name = nameOf(registration);
  const state = backoutState(registration.id, changes.rows, allocations);
  const teamName = state.kind === 'VACANT' ? teams.find(team => team.id === state.teamId)?.name ?? 'their team' : undefined;
  const reason = changes.rows.find(row => row.id === registration.id)?.backout_reason;
  const matches = candidates.filter(row => nameOf(row).toLowerCase().includes(search.trim().toLowerCase()));
  const chosen = candidates.find(row => row.id === chosenId);
  const close = () => { setOpen(undefined); setError(undefined); setSearch(''); setChosenId(undefined); };
  return <View style={styles.stack}>
    <View style={{ gap: 4 }}>
      <Text variant="h3">{name}</Text>
      <Text variant="caption" tone={state.kind === 'VACANT' ? 'accent' : 'muted'}>{state.kind === 'REPLACED'
        ? `Replaced by ${nameOf(registrations.find(row => row.id === state.byId))}`
        : teamName ? `Vacant place in ${teamName}` : 'Had no team'}</Text>
      {reason ? <Text variant="caption" tone="muted">Reason: {reason}</Text> : null}
    </View>
    {error ? <StateNotice error title="Player not updated" detail={error} /> : null}
    {state.kind === 'REPLACED' ? null : open === 'NEW' ? <PlayerForm submitLabel={`Add and replace ${name}`} busy={busy} onCancel={close}
      initial={{ name: '', role: registration.playing_role, phone: '', email: '' }}
      onSubmit={player => void run(() => api.replaceWithNewPlayer(registration.id, player), close)} />
      : open === 'POOL' ? <>
        {candidates.length > 5 ? <Input label="Search unassigned players" value={search} onChangeText={setSearch} placeholder="Search by player name" /> : null}
        {!matches.length ? <Text variant="caption" tone="muted">{candidates.length ? 'No unassigned players match.' : 'Every approved player already has a team. Add a new player instead.'}</Text> : null}
        <View style={styles.actions}>{matches.slice(0, MAX_CHOICES).map(row => <Button key={row.id} size="sm" disabled={busy}
          title={`${nameOf(row)} · ${PLAYING_ROLE_LABELS[row.playing_role]}`} variant={row.id === chosenId ? 'primary' : 'secondary'}
          accessibilityLabel={`Choose ${nameOf(row)}, ${PLAYING_ROLE_LABELS[row.playing_role]}`} onPress={() => setChosenId(row.id)} />)}</View>
        {matches.length > MAX_CHOICES ? <Text variant="caption" tone="muted">Showing {MAX_CHOICES} of {matches.length}. Search to find others.</Text> : null}
        <Button title={chosen ? `Replace ${name} with ${nameOf(chosen)}` : 'Choose a player'} disabled={!chosen} loading={busy}
          onPress={() => { if (chosen) void run(() => api.replaceWithPoolPlayer(registration.id, chosen.id), close); }} />
        <Button title="Add a new player instead" variant="secondary" disabled={busy} onPress={() => { setError(undefined); setOpen('NEW'); }} />
        <Button title="Cancel" variant="ghost" disabled={busy} onPress={close} />
      </> : <View style={styles.actions}>
        {state.kind === 'VACANT' ? <Button title="Replace" accessibilityLabel={`Replace ${name}`} size="sm" disabled={busy} onPress={() => setOpen('POOL')} /> : null}
        <Button title="Reinstate" accessibilityLabel={`Reinstate ${name}`} variant="secondary" size="sm" loading={busy} onPress={() => void run(() => api.reinstate(registration.id), close)} />
      </View>}
  </View>;
}

const styles = StyleSheet.create({ stack: { gap: 12 }, actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' } });
