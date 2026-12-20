import { Stack, useLocalSearchParams } from 'expo-router';
import React from 'react';
import { ScrollView, StyleSheet } from 'react-native';

import { useAuth } from '@/components/providers/AuthProvider';
import { Screen } from '@/components/ui/Screen';
import { SportStageLoader } from '@/components/ui/SportStageLoader';
import { AuctionYodhaImport } from '@/components/wricket/tournament/AuctionYodhaImport';
import { StateNotice } from '@/components/wricket/ui/StateNotice';
import { WricketHeader } from '@/components/wricket/ui/WricketHeader';
import { useSportFeatureFlag } from '@/hooks/useSportFeatureFlag';
import { useTournamentAccess } from '@/hooks/useTournamentAccess';
import { spacing } from '@/lib/theme/spacing';
import { isAuctionYodhaImportBuildEnabled } from '@/lib/wricket/tournament/auctionYodhaRelease';

/** `id` is the cloud tournament ID. */
export default function AuctionImportScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { session } = useAuth();
  const flag = useSportFeatureFlag('auction_yodha_import', 'CRICKET', session?.user.id);
  const { access, loading, error, retry } = useTournamentAccess(id);
  return <Screen padded={false}>
    <Stack.Screen options={{ headerShown: false }} />
    <WricketHeader title="Import from AuctionYodha" backTo={{ pathname: '/wricket/tournament/[id]', params: { id } }} />
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      {!isAuctionYodhaImportBuildEnabled() ? <StateNotice title="AuctionYodha import is unavailable" detail="This feature is not switched on yet." />
        : flag.loading || loading ? <SportStageLoader variant="section" message="Opening AuctionYodha import" detail="Checking organiser access" />
        : !flag.enabled ? <StateNotice title="AuctionYodha import is unavailable" detail="This feature is not switched on yet." />
        : error ? <StateNotice error title="Access check failed" detail={error} action={{ label: 'Try again', onPress: retry }} />
        : !access ? <StateNotice title="Organiser access required" detail="Only this tournament's organisers can import teams and players." />
        : <AuctionYodhaImport key={id} tournamentId={id} />}
    </ScrollView>
  </Screen>;
}
const styles = StyleSheet.create({ content: { padding: spacing.lg, paddingBottom: spacing.xxxl } });
