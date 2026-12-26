import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useIsFocused } from '@react-navigation/native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { SportStageLogo } from '@/components/branding/SportStageLogo';
import { useAuth } from '@/components/providers/AuthProvider';
import { Button } from '@/components/ui/Button';
import { Screen } from '@/components/ui/Screen';
import { SportStageLoader } from '@/components/ui/SportStageLoader';
import { Text } from '@/components/ui/Text';
import { getTournamentByCloudId } from '@/lib/wricket/db/repo';
import { syncTournamentData } from '@/lib/wricket/sync/tournamentSync';
import { tournamentGuestWorkspaceApi, type GuestTournamentWorkspace } from '@/lib/supabase/tournamentGuestWorkspace';
import { TournamentDetailContent, type TournamentTab } from '@/components/wricket/tournament/TournamentDetailScreen';
import { NON_CRICKET_SPORTS_ENABLED } from '@/lib/sports/platform/sportRelease';
import { colors } from '@/lib/theme/colors';
import { radius, spacing } from '@/lib/theme/spacing';

const cloudTournamentId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function browserTournamentId(): string | undefined {
  if (typeof window === 'undefined' || window.location?.pathname !== '/tournament') return undefined;
  const { search, hash } = window.location;
  const queryStart = hash.indexOf('?');
  // Expo Router can serialize the query after the browser fragment.
  const query = search || (queryStart >= 0 ? hash.slice(queryStart) : '');
  return new URLSearchParams(query).get('id') ?? undefined;
}

export default function SharedTournamentScreen() {
  const { id: routeId, tab } = useLocalSearchParams<{ id?: string; tab?: TournamentTab }>();
  const id = typeof routeId === 'string' && cloudTournamentId.test(routeId) ? routeId : browserTournamentId() ?? routeId;
  const auth = useAuth();
  const router = useRouter();
  const focused = useIsFocused();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [guest, setGuest] = useState<{ id: string; tournament: GuestTournamentWorkspace | null }>();
  const [guestError, setGuestError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const returnTo = id ? `/tournament?id=${encodeURIComponent(id)}` : '/tournament';
  const hasCricket = Boolean(auth.profile?.connectedSports.some(
    sport => sport.code === 'CRICKET' && sport.accessStatus === 'ACTIVE',
  ));
  const needsProfile = Boolean(auth.session && (
    auth.profile?.onboardingStatus !== 'COMPLETED' || !auth.profile.primarySport || auth.profile.detailsComplete === false
  ));
  const canOpenWorkspace = Boolean(auth.session && hasCricket && !needsProfile && !auth.authLinkError);
  const useGuestView = !auth.loading && !canOpenWorkspace;
  const validGuestId = typeof id === 'string' && cloudTournamentId.test(id);
  const guestTournament = guest?.id === id ? guest?.tournament : undefined;
  const guestHasLiveMatch = guestTournament?.matches.some(match =>
    ['IN_PROGRESS', 'INNINGS_BREAK', 'FOLLOW_ON_DECISION'].includes(match.status)) ?? false;

  useEffect(() => {
    if (!focused || !validGuestId || !useGuestView) return;
    let active = true;
    setGuestError(undefined);
    void tournamentGuestWorkspaceApi.get(id).then(tournament => {
      if (active) setGuest({ id, tournament });
    }).catch(() => {
      if (!active) return;
      setGuest(undefined);
      setGuestError('Could not check tournament access. Try again.');
    });
    return () => { active = false; };
  }, [focused, id, refresh, useGuestView, validGuestId]);

  useEffect(() => {
    if (!focused || !useGuestView || !guestHasLiveMatch) return;
    const timer = setInterval(() => setRefresh(value => value + 1), 15000);
    return () => clearInterval(timer);
  }, [focused, guestHasLiveMatch, useGuestView]);

  const openTournament = useCallback(async () => {
    if (!id || !auth.session || !canOpenWorkspace) return;
    setLoading(true);
    setError(undefined);
    try {
      await syncTournamentData(auth.session.user.id);
      const tournament = await getTournamentByCloudId(id);
      if (!tournament) throw new Error('This tournament is no longer available to your account.');
      router.replace({ pathname: '/wricket/tournament/[id]', params: { id: tournament.id } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not open this tournament.');
      setLoading(false);
    }
  }, [auth.session, canOpenWorkspace, id, router]);

  useEffect(() => { void openTournament(); }, [openTournament]);

  if (useGuestView && guestTournament) {
    return <TournamentDetailContent key={id} id={guestTournament.tournament.id} linkedTab={tab}
      guest={guestTournament} onGuestRefresh={() => setRefresh(value => value + 1)} />;
  }

  if (auth.loading || (useGuestView && validGuestId && guest?.id !== id && !guestError)) {
    return <Screen padded={false}><SportStageLoader message="Opening tournament" /></Screen>;
  }

  if (canOpenWorkspace && loading) {
    return <Screen padded={false}><SportStageLoader message="Opening tournament stage" detail="Syncing tournament info, teams, captains, and fixtures" /></Screen>;
  }

  const accessMessage = guestError ?? error ?? (
    !validGuestId ? 'This tournament link is incomplete.'
    : !auth.session ? 'Sign in to open this tournament.'
    : needsProfile ? 'Complete your profile to open this tournament.'
    : !hasCricket ? 'Add Cricket to your SportStage apps to view this tournament.'
    : 'Preparing the complete tournament page.'
  );
  return <Screen>
    <View style={styles.page}>
      <View style={styles.brandRow}><SportStageLogo size={54} /><View><Text variant="overline" tone="accent">SPORTSTAGE INVITE</Text><Text variant="caption" tone="muted">{NON_CRICKET_SPORTS_ENABLED ? 'Every sport. One stage.' : 'Your game. One stage.'}</Text></View></View>
      <View style={styles.card}>
        <View style={styles.icon}><MaterialCommunityIcons name="trophy-outline" size={34} color={colors.gold} /></View>
        <Text variant="h1">Tournament shared with you</Text>
        <Text tone="muted" style={styles.copy}>{accessMessage}</Text>
        {!auth.session && validGuestId && !guestError ? <Button title="Sign in to SportStage" onPress={() => router.push({ pathname: '/auth', params: { returnTo } })} fullWidth /> : null}
        {needsProfile && validGuestId && !guestError ? <Button title="Complete your profile" onPress={() => router.push({ pathname: '/onboarding', params: { returnTo } })} fullWidth /> : null}
        {auth.session && !needsProfile && !hasCricket && !guestError ? <Button title="Choose your sports" onPress={() => router.push('/apps')} fullWidth /> : null}
        {canOpenWorkspace && error ? <Button title="Try again" onPress={() => void openTournament()} fullWidth /> : null}
        {guestError ? <Button title="Try again" onPress={() => setRefresh(value => value + 1)} fullWidth /> : null}
        <Pressable onPress={() => router.replace('/live')} style={styles.back}><MaterialCommunityIcons name="arrow-left" size={17} color={colors.textMuted} /><Text variant="caption" tone="muted">BACK TO LIVE SCORES</Text></Pressable>
      </View>
    </View>
  </Screen>;
}

const styles = StyleSheet.create({
  page: { flex: 1, justifyContent: 'center', gap: spacing.xl, paddingVertical: spacing.xxl },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  card: { gap: spacing.md, padding: spacing.xl, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: radius.xl, backgroundColor: colors.surface },
  icon: { width: 58, height: 58, alignItems: 'center', justifyContent: 'center', borderRadius: radius.lg, backgroundColor: colors.goldMuted },
  copy: { lineHeight: 22 },
  back: { minHeight: 42, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
});
