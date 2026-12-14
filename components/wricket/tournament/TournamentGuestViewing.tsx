import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { View } from 'react-native';

import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { Text } from '@/components/wricket/ui/Text';
import { tournamentGuestApi } from '@/lib/supabase/tournamentGuestApi';
import { spacing } from '@/lib/theme/spacing';

export function TournamentGuestViewing({ tournamentId }: { tournamentId: string }) {
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  useFocusEffect(useCallback(() => {
    let active = true;
    setEnabled(undefined);
    setError(undefined);
    void tournamentGuestApi.isEnabled(tournamentId).then(value => {
      if (active) setEnabled(value);
    }).catch(() => {
      if (active) setError('Could not load viewing access. Reopen tournament settings to retry.');
    });
    return () => { active = false; };
  }, [tournamentId]));

  async function save() {
    if (enabled === undefined || saving) return;
    setSaving(true);
    setError(undefined);
    try {
      setEnabled(await tournamentGuestApi.setEnabled(tournamentId, !enabled));
    } catch {
      setError('Could not change viewing access. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return <Card style={{ gap: spacing.sm }}>
    <Text variant="h3">Tournament viewing</Text>
    {enabled !== undefined ? <>
      <Text variant="bodyStrong">{enabled ? 'Public' : 'Private'}</Text>
      <Text tone="muted">{enabled ? 'Anyone with the share link can view teams, fixtures and public scores.' : 'Viewers need to sign in to open the tournament.'}</Text>
      <View><Button title={enabled ? 'Make private' : 'Make public'} variant="secondary" loading={saving} onPress={() => void save()} /></View>
    </> : !error ? <Text tone="muted">Loading viewing access…</Text> : null}
    {error ? <Text tone="danger">{error}</Text> : null}
  </Card>;
}
