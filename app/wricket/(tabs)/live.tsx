import { useFocusEffect, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';

import { useAuth } from '@/components/providers/AuthProvider';
import { StateNotice } from '@/components/wricket/ui/StateNotice';
import { Screen } from '@/components/ui/Screen';
import { SportStageLoader } from '@/components/ui/SportStageLoader';
import { Text } from '@/components/wricket/ui/Text';
import { CloudLiveMatch, LiveMatchCursor, liveMatchApi } from '@/lib/supabase/liveMatchApi';
import { MatchCard } from '@/components/wricket/my-wricket/MatchesSection';
import { playerMatchesApi, PlayerMatchItem, playerMatchCategory } from '@/lib/supabase/playerMatchesApi';
import { DesignIcon } from '@/components/wricket/ui/DesignIcon';
import { LinkRow, SectionHeading } from '@/components/wricket/ui/DesignRows';
import { CricketMatchCard } from '@/components/wricket/ui/CricketMatchCard';
import { Button } from '@/components/wricket/ui/Button';
import { MyCricketTasks } from '@/components/wricket/my-wricket/MyCricketTasks';
import { colors } from '@/lib/wricket/presentation/design';
import { LiveVideoBadge } from '@/components/streaming/LiveVideoBadge';
import { useLiveVideoMatchIds } from '@/lib/streaming/useMatchStream';
import { applyCardFeedMessage, followMatchCards, type MatchFeedMessage } from '@/lib/live/matchFeed';
import { isLiveBroadcastEnabled } from '@/lib/live/matchFeedContract';

export default function HomeScreen() {
  const router = useRouter();
  const auth = useAuth();
  const [matches, setMatches] = useState<CloudLiveMatch[]>([]);
  const [personalMatches, setPersonalMatches] = useState<PlayerMatchItem[]>([]);
  const [personalError, setPersonalError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<LiveMatchCursor>();
  const [error, setError] = useState<string>();
  const pageRequestRef = useRef(false);
  const updateTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  // Broadcast feed (scaling stage 1): constant for a build; off keeps the original subscriptions.
  const broadcast = isLiveBroadcastEnabled();
  const matchesRef = useRef(matches);
  useEffect(() => { matchesRef.current = matches; }, [matches]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [livePage, personal] = await Promise.all([liveMatchApi.listPage(),
        auth.session ? playerMatchesApi.listMine(auth.session.user.id).catch(() => null) : Promise.resolve([])]);
      setPersonalError(personal === null);
      setPersonalMatches((personal ?? []).filter(match => playerMatchCategory(match.status) !== 'LIVE').slice(0, 3));
      setMatches(livePage.matches);
      setNextCursor(livePage.nextCursor);
      setHasMore(livePage.hasMore);
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not refresh Home');
    } finally { setLoading(false); }
  }, [auth.session]);

  const loadMore = useCallback(async () => {
    if (!hasMore || !nextCursor || pageRequestRef.current) return;
    pageRequestRef.current = true;
    setLoadingMore(true);
    try {
      const page = await liveMatchApi.listPage(nextCursor);
      setMatches(current => {
        const existing = new Set(current.map(match => match.id));
        return [...current, ...page.matches.filter(match => !existing.has(match.id))];
      });
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load more live matches');
    } finally {
      pageRequestRef.current = false;
      setLoadingMore(false);
    }
  }, [hasMore, nextCursor]);

  const refreshLoadedMatch = useCallback((matchId: string) => {
    const existingTimer = updateTimersRef.current.get(matchId);
    if (existingTimer) clearTimeout(existingTimer);
    updateTimersRef.current.set(matchId, setTimeout(() => {
      updateTimersRef.current.delete(matchId);
      void liveMatchApi.getSummary(matchId).then(updated => {
        setMatches(current => updated
          ? current.map(match => match.id === matchId ? { ...updated, eligibilityReason: match.eligibilityReason } : match)
          : current.filter(match => match.id !== matchId));
      });
    }, 150));
  }, []);

  useFocusEffect(useCallback(() => { void load(); }, [load]));
  const loadedMatchIds = useMemo(() => matches.map(match => match.id), [matches]);
  const loadedMatchIdsKey = loadedMatchIds.join(',');
  useEffect(() => broadcast ? undefined : liveMatchApi.subscribeLoaded(loadedMatchIds, refreshLoadedMatch), [broadcast, loadedMatchIdsKey, refreshLoadedMatch]); // eslint-disable-line react-hooks/exhaustive-deps
  // Broadcast path: cards apply each match's score messages in place (no read per
  // ball); only structural changes refresh one card. Past the channel cap, cards poll.
  const applyCardMessage = useCallback((matchId: string, message: MatchFeedMessage) => {
    const current = matchesRef.current.find(match => match.id === matchId);
    if (!current) return;
    if (applyCardFeedMessage(current, message).refresh) refreshLoadedMatch(matchId);
    setMatches(list => list.map(match => match.id === matchId ? applyCardFeedMessage(match, message).match : match));
  }, [refreshLoadedMatch]);
  const stopCardFeeds = useRef<() => void>(undefined);
  useEffect(() => {
    const stopPrevious = stopCardFeeds.current;
    // Attach the new list first so cards that remain visible keep their channel.
    stopCardFeeds.current = broadcast && loadedMatchIdsKey
      ? followMatchCards(loadedMatchIdsKey.split(','), { onMessage: applyCardMessage, onRefresh: refreshLoadedMatch })
      : undefined;
    stopPrevious?.();
  }, [broadcast, loadedMatchIdsKey, applyCardMessage, refreshLoadedMatch]);
  useEffect(() => () => stopCardFeeds.current?.(), []);
  // New or finished public matches: reload the first page quietly (no spinner).
  const reloadLiveList = useCallback(async () => {
    try {
      const page = await liveMatchApi.listPage();
      setMatches(page.matches);
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
    } catch {
      // Cards keep their last scores; pull to refresh or the next status change retries.
    }
  }, []);
  useEffect(() => broadcast ? liveMatchApi.subscribeList(() => { void reloadLiveList(); }) : undefined, [broadcast, reloadLiveList]);
  const liveVideoMatchIds = useLiveVideoMatchIds(loadedMatchIds);
  useEffect(() => () => {
    updateTimersRef.current.forEach(timer => clearTimeout(timer));
    updateTimersRef.current.clear();
  }, []);
  const openMatch = (id: string) => router.push({ pathname: '/wricket/match/[id]/live', params: { id } });
  // First-time players have no history yet: show them where each cricket task lives.
  const newToWricket = Boolean(auth.session) && !loading && !personalError && !personalMatches.length;
  return <Screen padded={false} edges={['left', 'right', 'bottom']}>
    <ScrollView refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} />} contentContainerStyle={styles.content}>
      <View><Text variant="overline" tone="muted">{new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date())}</Text>
        <Text variant="h1" style={{ marginTop: 8 }}>Good day for cricket.</Text>
        <Text tone="muted" style={{ marginTop: 8 }}>Score a match, run a tournament or follow live cricket.</Text></View>
      <Pressable accessibilityRole="button" accessibilityLabel="Score a match" style={styles.primary}
        onPress={() => auth.session ? router.push('/wricket/match/new') : router.push({ pathname: '/auth', params: { returnTo: '/wricket/match/new' } })}>
        <DesignIcon name="plus" size={17} color={colors.accentInk} /><Text variant="bodyStrong" style={{ color: colors.accentInk }}>Score a match</Text>
      </Pressable>
      <MyCricketTasks compact />
      {newToWricket ? <View>
        <SectionHeading title="Get started" />
        <LinkRow title="Create a tournament" detail="Set up teams, fixtures and scoring for your competition" icon="trophy" onPress={() => router.push('/wricket/tournament/new')} />
        <LinkRow title="Follow a tournament" detail="Find a competition you play in or support" icon="search" onPress={() => router.push('/wricket/tournaments')} />
        <LinkRow title="Find players and teams" detail="Search people, squads and clubs" icon="users" onPress={() => router.push('/wricket/search')} />
      </View> : null}
      <SectionHeading title="Live now" />
      {loading && !matches.length ? <SportStageLoader variant="compact" message="Finding live cricket" detail="" /> : null}
      {matches.map(match => liveVideoMatchIds.has(match.id)
        ? <View key={match.id}><CricketMatchCard match={match} onPress={() => openMatch(match.id)} /><LiveVideoBadge style={styles.videoBadge} /></View>
        : <CricketMatchCard key={match.id} match={match} onPress={() => openMatch(match.id)} />)}
      {!loading && !matches.length && !error ? <StateNotice title="The field is quiet." detail="Live matches will appear here when play begins." /> : null}
      {error ? <StateNotice error title="Live scores are unavailable" detail={error} action={{ label: 'Try again', onPress: () => void load() }} /> : null}
      {hasMore ? <Button title="More matches" variant="secondary" loading={loadingMore} onPress={() => void loadMore()} /> : null}
      <SectionHeading title="Your matches" action="View all" onPress={() => router.push({ pathname: '/wricket/my-wricket', params: { section: 'matches' } })} />
      {personalMatches.map(match => <MatchCard key={match.id} match={match} onPress={() => openMatch(match.id)} />)}
      {personalError ? <StateNotice error title="Match history unavailable" detail="Your upcoming and recent matches could not be loaded." action={{ label: 'Try again', onPress: () => void load() }} /> : !loading && !personalMatches.length ? <Text tone="muted">{auth.session ? 'No upcoming or recent matches in your playing history.' : 'Sign in to see your upcoming and recent matches.'}</Text> : null}
    </ScrollView>
  </Screen>;
}
const styles = StyleSheet.create({
  content: { paddingHorizontal: 18, paddingTop: 19, paddingBottom: 30, gap: 14 },
  videoBadge: { position: 'absolute', top: -8, right: 14 },
  primary: { minHeight: 46, borderRadius: 10, paddingVertical: 13, paddingHorizontal: 15, flexDirection: 'row', gap: 9, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.accent },
});
