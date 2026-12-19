import { Stack, useLocalSearchParams } from 'expo-router';
import React from 'react';
import { ScrollView, StyleSheet } from 'react-native';

import { useAuth } from '@/components/providers/AuthProvider';
import { Screen } from '@/components/ui/Screen';
import { SportStageLoader } from '@/components/ui/SportStageLoader';
import { TournamentPlayerImport } from '@/components/wricket/tournament/TournamentPlayerImport';
import { StateNotice } from '@/components/wricket/ui/StateNotice';
import { WricketHeader } from '@/components/wricket/ui/WricketHeader';
import { useSportFeatureFlag } from '@/hooks/useSportFeatureFlag';
import { useTournamentAccess } from '@/hooks/useTournamentAccess';
import { spacing } from '@/lib/theme/spacing';

/** `id` is the cloud tournament ID. */
export default function TournamentImportScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { session } = useAuth();
  const flag = useSportFeatureFlag('tournament_excel_import', 'CRICKET', session?.user.id);
  const { access, loading, error, retry } = useTournamentAccess(id);
  return <Screen padded={false}>
    <Stack.Screen options={{ headerShown: false }} />
    <WricketHeader title="Import players" backTo={{ pathname: '/wricket/tournament/[id]', params: { id } }} />
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      {flag.loading || loading ? <SportStageLoader variant="section" message="Opening player import" detail="Checking organiser access" />
        : !flag.enabled ? <StateNotice title="Player import is unavailable" detail="This feature is not switched on yet." />
        : error ? <StateNotice error title="Access check failed" detail={error} action={{ label: 'Try again', onPress: retry }} />
        : !access ? <StateNotice title="Organiser access required" detail="Only this tournament's organisers can import players." />
        : <TournamentPlayerImport key={id} tournamentId={id} />}
    </ScrollView>
  </Screen>;
}
const styles = StyleSheet.create({ content: { padding: spacing.lg, paddingBottom: spacing.xxxl } });
