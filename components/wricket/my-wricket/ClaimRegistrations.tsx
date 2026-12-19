import React, { useCallback, useRef, useState } from 'react';
import { View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { StateNotice } from '@/components/wricket/ui/StateNotice';
import { Text } from '@/components/wricket/ui/Text';
import { useSportFeatureFlag } from '@/hooks/useSportFeatureFlag';
import { tournamentPlayerChangesApi as api, type ClaimableRegistration } from '@/lib/supabase/tournamentPlayerChangesApi';
import { PLAYING_ROLE_LABELS } from '@/lib/supabase/tournamentRegistrationApi';

/** Optional: links players an organiser imported with this account's verified phone. */
export function ClaimRegistrations({ accountId, onClaimed }: { accountId: string; onClaimed: () => void }) {
  const { enabled } = useSportFeatureFlag('tournament_excel_import', 'CRICKET', accountId);
  const [rows, setRows] = useState<ClaimableRegistration[]>([]);
  const [confirmId, setConfirmId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const gate = useRef(false);
  const [error, setError] = useState<string>();
  useFocusEffect(useCallback(() => {
    if (!enabled) return;
    let active = true;
    // Claiming is optional, so a failed check must not get in the way of the applications list.
    void api.claimable().then(value => { if (active) setRows(value); }).catch(() => undefined);
    return () => { active = false; };
  }, [enabled]));
  const claim = async (row: ClaimableRegistration) => {
    if (gate.current) return;
    gate.current = true; setBusy(true); setError(undefined);
    try {
      await api.claim(row.registration_id);
      // One account holds one registration per tournament.
      setRows(current => current.filter(item => item.tournament_id !== row.tournament_id));
      setConfirmId(undefined);
      onClaimed();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not add this registration. Try again.'); }
    finally { gate.current = false; setBusy(false); }
  };
  if (!enabled || !rows.length) return null;
  return <>{rows.map(row => <Card key={row.registration_id} style={{ gap: 12 }}>
    <Text variant="overline" tone="muted">ADDED BY THE ORGANISER</Text>
    <Text variant="h3">{row.tournament_name}</Text>
    <Text variant="caption" tone="muted">{row.player_name} · {PLAYING_ROLE_LABELS[row.playing_role]}</Text>
    {confirmId === row.registration_id ? <>
      {error ? <StateNotice error title="Registration not added" detail={error} /> : null}
      <Text variant="caption">Add {row.player_name} in {row.tournament_name} to your profile? You can’t undo this in the app.</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        <Button title={`Yes, I’m ${row.player_name}`} loading={busy} onPress={() => void claim(row)} />
        <Button title="Cancel" variant="ghost" disabled={busy} onPress={() => setConfirmId(undefined)} />
      </View>
    </> : <>
      <Text variant="caption">This player has your phone number. If it’s you, add the tournament and its matches to your profile.</Text>
      <Button title="This is me" accessibilityLabel={`I am ${row.player_name} in ${row.tournament_name}`} variant="secondary" disabled={busy} onPress={() => { setError(undefined); setConfirmId(row.registration_id); }} />
    </>}
  </Card>)}</>;
}
