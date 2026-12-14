import React, { useCallback, useEffect, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';
import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { StateNotice } from '@/components/wricket/ui/StateNotice';
import { Text } from '@/components/wricket/ui/Text';
import { colors } from '@/lib/wricket/presentation/design';
import { tournamentOrganisersApi, type OrganiserSearchResult, type TournamentOrganiser } from '@/lib/supabase/tournamentOrganisersApi';

export function TournamentOrganisers({ tournamentId, owner }: { tournamentId: string; owner: boolean }) {
  const [members, setMembers] = useState<TournamentOrganiser[]>([]);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<OrganiserSearchResult[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [searching, setSearching] = useState(false);
  const [searched, setSearched] = useState(false);
  const [pending, setPending] = useState<{ id: string; name: string; enabled: boolean }>();
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [revision, setRevision] = useState(0);
  const load = useCallback(async () => {
    setLoading(true);
    try { setMembers(await tournamentOrganisersApi.list(tournamentId)); setError(undefined); }
    catch (cause) { setError(message(cause)); }
    finally { setLoading(false); }
  }, [tournamentId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    let active = true;
    setResults([]);
    setSearched(false);
    if (!owner || query.trim().length < 2) { setSearching(false); return; }
    setSearching(true);
    const timer = setTimeout(() => {
      void tournamentOrganisersApi.search(tournamentId, query).then(rows => {
        if (active) { setResults(rows); setSearched(true); }
      }).catch(cause => { if (active) setError(message(cause)); })
        .finally(() => { if (active) setSearching(false); });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [owner, tournamentId, query, revision]);

  const save = async () => {
    if (!pending || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await tournamentOrganisersApi.setAccess(tournamentId, pending.id, pending.enabled);
      setPending(undefined);
      setRevision(value => value + 1);
      await load();
    } catch (cause) { setError(message(cause)); }
    finally { saving.current = false; setBusy(false); }
  };

  return <View style={{ gap: 16 }}>
    <Text variant="h2">Organiser access</Text>
    <Text tone="muted">Co-organisers can manage registrations, payment status, teams, fixtures, scorers and tournament settings. The owner manages organiser access and tournament deletion.</Text>
    {error ? <StateNotice error title="Could not update organiser access" detail={error} action={{ label: 'Refresh', onPress: () => void load() }} /> : null}
    {pending ? <Card>
      <Text variant="h3">{pending.enabled ? 'Add' : 'Remove'} {pending.name}?</Text>
      <Text tone="muted">{pending.enabled ? 'This member will receive organiser access to this tournament.' : 'Their organiser access will end. Manage their scorer assignments through Scorer access.'}</Text>
      <View style={{ flexDirection: 'row', gap: 12, marginTop: 12 }}>
        <Button title="Cancel" variant="secondary" disabled={busy} onPress={() => setPending(undefined)} />
        <Button title={pending.enabled ? 'Grant access' : 'Remove access'} variant={pending.enabled ? 'primary' : 'danger'} loading={busy} onPress={() => void save()} />
      </View>
    </Card> : null}
    <Card>
      <Text variant="h3">Tournament organisers</Text>
      {loading ? <Text tone="muted">Loading organisers…</Text> : members.map(member => <View key={member.account_id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 16 }}>
        <View style={{ flex: 1 }}><Text variant="bodyStrong">{member.display_name}</Text><Text variant="caption" tone="muted">{member.role === 'OWNER' ? 'Owner' : 'Co-organiser'}</Text></View>
        {owner && member.role === 'ADMIN' ? <Button title="Remove" size="sm" variant="ghost" disabled={busy} onPress={() => setPending({ id: member.account_id, name: member.display_name, enabled: false })} /> : null}
      </View>)}
    </Card>
    {owner ? <Card>
      <Text variant="h3">Add co-organiser</Text>
      <TextInput accessibilityLabel="Search members by name" placeholder="Search members by name" placeholderTextColor={colors.textDim}
        value={query} onChangeText={setQuery} editable={!busy} autoCorrect={false}
        style={{ color: colors.text, borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 14, marginTop: 12 }} />
      {searching ? <Text tone="muted">Searching…</Text> : null}
      {searched && !results.length ? <Text tone="muted">No members found. Ask them to create a SportStage account first.</Text> : null}
      {results.map(member => <View key={member.account_id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 16 }}>
        <View style={{ flex: 1 }}><Text variant="bodyStrong">{member.display_name}</Text><Text variant="caption" tone="muted">Account {member.account_id.slice(0, 8)}</Text></View>
        <Button title={member.is_assigned ? 'Added' : 'Add'} size="sm" variant="secondary" disabled={busy || member.is_assigned}
          onPress={() => setPending({ id: member.account_id, name: member.display_name, enabled: true })} />
      </View>)}
    </Card> : null}
  </View>;
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'Please refresh and try again.';
}
