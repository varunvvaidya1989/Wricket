import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, View } from 'react-native';

import { StatusBadge } from '@/components/wricket/ui/StatusBadge';
import { Card } from '@/components/wricket/ui/Card';
import { TournamentSponsors } from '@/components/sponsors/TournamentSponsors';
import { Screen } from '@/components/ui/Screen';
import { Text } from '@/components/wricket/ui/Text';
import { CloudLiveTournament, liveMatchApi } from '@/lib/supabase/liveMatchApi';
import { colors } from '@/lib/wricket/presentation/design';
import { spacing } from '@/lib/theme/spacing';
import { formatOver } from '@/lib/wricket/domain/scoring';
import { applyCardFeedMessage, followMatchCards } from '@/lib/live/matchFeed';
import { isLiveBroadcastEnabled } from '@/lib/live/matchFeedContract';

/** Coalesces structural refreshes (new innings, status changes) into one list read. */
const CARD_REFRESH_DEBOUNCE_MS = 500;

export default function TournamentLivePage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const [tournament, setTournament] = useState<CloudLiveTournament>();
  const [loading, setLoading] = useState(true);
  const tournamentRef = useRef(tournament);
  useEffect(() => { tournamentRef.current = tournament; }, [tournament]);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      setTournament((await liveMatchApi.listTournaments()).find(item => item.id === id));
    } finally {
      setLoading(false);
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => liveMatchApi.subscribeList(() => void load()), [load]);
  // Broadcast path: subscribeList only reports status changes, so follow the
  // shown matches' topics for scores and apply them in place.
  const broadcast = isLiveBroadcastEnabled();
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const matchIdsKey = useMemo(() => (tournament?.matches ?? []).map(match => match.id).join(','), [tournament]);
  useEffect(() => {
    if (!broadcast || !matchIdsKey) return;
    const refresh = () => {
      if (refreshTimer.current) return;
      refreshTimer.current = setTimeout(() => { refreshTimer.current = undefined; void load(); }, CARD_REFRESH_DEBOUNCE_MS);
    };
    const stop = followMatchCards(matchIdsKey.split(','), {
      onMessage: (matchId, message) => {
        setTournament(current => current && {
          ...current,
          matches: current.matches.map(match => match.id === matchId ? applyCardFeedMessage(match, message).match : match),
        });
        const shown = tournamentRef.current?.matches.find(match => match.id === matchId);
        if (shown && applyCardFeedMessage(shown, message).refresh) refresh();
      },
      onRefresh: refresh,
    });
    return () => {
      stop();
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = undefined;
    };
  }, [broadcast, load, matchIdsKey]);

  return (
    <Screen padded={false}>
      <Stack.Screen options={{ title: tournament?.name ?? 'Tournament live' }} />
      <ScrollView
        refreshControl={<RefreshControl refreshing={loading} onRefresh={() => void load()} />}
        contentContainerStyle={styles.content}
      >
        <View>
          <Text variant="overline" tone="muted">TOURNAMENT</Text>
          <Text variant="h1">{tournament?.name ?? 'Live matches'}</Text>
          <Text variant="body" tone="muted" style={{ marginTop: spacing.xs }}>
            Live scores, commentary, scorecards and match insights.
          </Text>
        </View>
        {tournament ? <TournamentSponsors key={tournament.id} parent={{ kind: 'cricket', id: tournament.id }} /> : null}
        {!loading && !tournament && <Text tone="muted">This tournament is no longer live.</Text>}
        {tournament?.matches.map(match => (
          <Card key={match.id} onPress={() => router.push({
            pathname: '/wricket/match/[id]/live',
            params: { id: match.id },
          })}>
            <View style={styles.row}>
              <StatusBadge status={match.status} />
              <Text variant="caption" tone="dim" style={{ marginLeft: 'auto' }}>
                {formatOver(match.score.legalBalls)} ov
              </Text>
            </View>
            <View style={styles.matchRow}>
              <View style={{ flex: 1 }}>
                <Text variant="h3">{match.teamA.name}</Text>
                <Text variant="h3">{match.teamB.name}</Text>
              </View>
              <Text variant="h2">{match.score.runs}/{match.score.wickets}</Text>
              <MaterialCommunityIcons name="chevron-right" size={24} color={colors.textMuted} />
            </View>
            {match.venue && <Text variant="caption" tone="muted">{match.venue}</Text>}
          </Card>
        ))}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl, gap: spacing.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  liveDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.danger },
  matchRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, marginVertical: spacing.md },
});
