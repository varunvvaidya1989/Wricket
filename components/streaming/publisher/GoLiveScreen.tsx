import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Alert, Linking, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useNavigation, usePreventRemove } from '@react-navigation/native';
import { useRouter } from 'expo-router';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import * as ScreenOrientation from 'expo-screen-orientation';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { DesignIcon } from '@/components/wricket/ui/DesignIcon';
import { Text } from '@/components/wricket/ui/Text';
import { WricketHeader } from '@/components/wricket/ui/WricketHeader';
import { QUALITY_PROFILES, type MatchStream, type QualityProfileId, type StreamVisibility } from '@/lib/streaming/contract';
import {
  PUBLISHER_TIMING,
  allowanceStatus,
  canRetry,
  createPublisherState,
  followsServerRow,
  isServerEnded,
  isStreamActive,
  liveElapsedSeconds,
  needsProductionMode,
  publisherReducer,
  reconnectSecondsLeft,
  serverEndReason,
  shouldAttemptReconnect,
  type PublisherEndReason,
} from '@/lib/streaming/publisherState';
import {
  PROFILE_ORDER,
  connectionHealth,
  createQualityMonitor,
  observeBitrate,
  observeConnected,
  observeDrop,
  observeHeat,
  selectInitialProfile,
  type HeatLevel,
  type QualityDecision,
} from '@/lib/streaming/qualitySelection';
import { StreamApiError, streamApi } from '@/lib/streaming/streamApi';
import { getMatch } from '@/lib/wricket/db/repo';
import { colors } from '@/lib/wricket/presentation/design';

import { Publisher, publisherSupported, requestPublisherPermissions } from './Publisher';
import { PublisherUnavailable } from './PublisherUnavailable';
import {
  allowanceLabel,
  allowanceWarning,
  defaultVisibility,
  describeStreamFailure,
  endedCopy,
  failureTitle,
  formatBitrate,
  formatClock,
  visibilityOptions,
} from './publisherLogic';
import type { PublisherEvent, PublisherHandle, PublisherPermissions } from './types';
import { StreamScoreBug } from '@/components/streaming/StreamScoreBug';
import { useLiveScoreSnapshot } from '@/components/streaming/useLiveScoreSnapshot';

const KEEP_AWAKE_TAG = 'sportstage-live-stream';
const HEALTH = {
  GOOD: { label: 'Strong connection', color: colors.accent },
  FAIR: { label: 'Weak connection', color: colors.gold },
  POOR: { label: 'Poor connection', color: colors.danger },
} as const;

const END_FAILED_MESSAGE = 'This phone has stopped streaming, but SportStage could not mark the stream as ended, so viewers may still see it as live. Check your connection and tap End stream to try again.';

function confirmAction(title: string, message: string, confirmLabel: string, onConfirm: () => void, cancelLabel = 'Keep streaming') {
  if (Platform.OS === 'web') {
    if (globalThis.confirm(`${title}\n\n${message}`)) onConfirm();
    return;
  }
  Alert.alert(title, message, [
    { text: cancelLabel, style: 'cancel' },
    { text: confirmLabel, style: 'destructive', onPress: onConfirm },
  ]);
}

function streamFailure(error: unknown, periodEndsAt: string | undefined) {
  // StreamApiError messages come from our own Edge Functions and are user-facing.
  // A spent-budget refusal carries the allowance; its periodEndsAt is the reset date.
  return error instanceof StreamApiError
    ? describeStreamFailure(error.code, error.message, error.usage?.periodEndsAt ?? periodEndsAt, Date.now())
    : describeStreamFailure(undefined, undefined, periodEndsAt, Date.now());
}

/**
 * "Go live" production flow for the streaming phone (plan §8): audience,
 * consent, pre-live checks, preview, live controls and the ended summary.
 * The caller has already checked isLiveVideoEnabled().
 */
export function GoLiveScreen({ matchId }: { matchId: string }) {
  if (!publisherSupported) {
    return <SafeAreaView style={styles.page} edges={['top', 'left', 'right']}>
      <WricketHeader title="Go live" backTo="/wricket" />
      <View style={styles.padded}><PublisherUnavailable /></View>
    </SafeAreaView>;
  }
  return <GoLiveFlow matchId={matchId} />;
}

function GoLiveFlow({ matchId }: { matchId: string }) {
  const router = useRouter();
  const navigation = useNavigation();
  const [state, dispatch] = useReducer(publisherReducer, undefined, () => createPublisherState(selectInitialProfile()));
  const [tournamentMatch, setTournamentMatch] = useState<boolean>();
  const [visibility, setVisibility] = useState<StreamVisibility>('TOURNAMENT');
  const [consent, setConsent] = useState(false);
  const [permissions, setPermissions] = useState<PublisherPermissions>();
  const [muted, setMuted] = useState(false);
  const [bitrate, setBitrate] = useState<number>();
  const [heat, setHeat] = useState<HeatLevel>('NORMAL');
  const [notice, setNotice] = useState<string>();
  const [now, setNow] = useState(() => Date.now());
  const publisher = useRef<PublisherHandle>(null);
  const stream = useRef<MatchStream | null>(null);
  const quality = useRef(createQualityMonitor(state.profileId));
  const stateRef = useRef(state);
  const ending = useRef(false);
  // Server-side stream row: open from stream-create until stream-end succeeds.
  const [streamOpen, setStreamOpen] = useState(false);
  const [endError, setEndError] = useState<string>();
  const serverClosed = useRef(false);
  const endInFlight = useRef<Promise<boolean> | null>(null);

  useEffect(() => { stateRef.current = state; }, [state]);
  // Scored on another phone; shown over the camera so the streamer sees what viewers see.
  const score = useLiveScoreSnapshot(matchId);

  // Audience default: tournament members for tournament matches, otherwise public.
  useEffect(() => {
    let active = true;
    void getMatch(matchId).then(match => {
      if (!active) return;
      setTournamentMatch(Boolean(match?.tournamentId));
      setVisibility(defaultVisibility(match?.tournamentId));
    }).catch(() => { if (active) setTournamentMatch(true); });
    return () => { active = false; };
  }, [matchId]);

  // Landscape + keep awake from preview until the stream has ended.
  const production = needsProductionMode(state);
  useEffect(() => {
    if (!production) return;
    void activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => undefined);
    void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.LANDSCAPE).catch(() => undefined);
    return () => {
      void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => undefined);
      void ScreenOrientation.unlockAsync().catch(() => undefined);
    };
  }, [production]);

  // One-second clock while on air: timer, reconnect deadline, duration limit.
  const ticking = isStreamActive(state);
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => {
      const at = Date.now();
      setNow(at);
      dispatch({ type: 'TICK', at });
    }, 1_000);
    return () => clearInterval(timer);
  }, [ticking]);

  // Restart the publisher when the library has given up retrying (backoff from the reducer).
  useEffect(() => {
    if (!shouldAttemptReconnect(state, now)) return;
    publisher.current?.restart();
    dispatch({ type: 'RECONNECT_ATTEMPTED', at: now });
  }, [state, now]);

  /**
   * Ends the server-side stream. One request at a time; once it has succeeded
   * it is never sent again. Resolves false (and shows END_FAILED_MESSAGE) when
   * stream-end failed, so the streamer can retry.
   */
  const endOnServer = useCallback((): Promise<boolean> => {
    const id = stream.current?.id;
    if (!id || serverClosed.current) return Promise.resolve(true);
    if (endInFlight.current) return endInFlight.current;
    const request = streamApi.end(id)
      .then(() => {
        serverClosed.current = true;
        setStreamOpen(false);
        setEndError(undefined);
        return true;
      })
      .catch(() => {
        setEndError(END_FAILED_MESSAGE);
        return false;
      })
      .finally(() => { endInFlight.current = null; });
    endInFlight.current = request;
    return request;
  }, []);

  // Unmounted with the row still open (a route change we did not intercept): end it, best effort.
  useEffect(() => () => {
    const id = stream.current?.id;
    if (id && !serverClosed.current && !endInFlight.current) void streamApi.end(id).catch(() => undefined);
  }, []);

  // ENDING (user or duration limit): stop the camera upload, then tell the server once.
  useEffect(() => {
    if (state.phase !== 'ENDING' || ending.current) return;
    ending.current = true;
    publisher.current?.stop();
    void endOnServer().finally(() => dispatch({ type: 'STOPPED', at: Date.now() }));
  }, [state.phase, endOnServer]);

  // Follow our stream row while on air: if the server ends it (allowance spent,
  // moderator, sweep), stop cleanly instead of reconnecting to a closed input.
  // Realtime changes give the quick answer; a light poll covers missed events.
  const followedStreamId = streamOpen && followsServerRow(state) ? stream.current?.id : undefined;
  useEffect(() => {
    if (!followedStreamId) return;
    let active = true;
    let inFlight = false;
    const check = () => {
      if (!active || inFlight) return;
      inFlight = true;
      // Our own row by id: a newer stream for the match must not hide our end.
      streamApi.get(followedStreamId)
        .then(row => {
          if (!active || !isServerEnded(row, followedStreamId)) return;
          // Already closed on the server: never send stream-end for it.
          serverClosed.current = true;
          setStreamOpen(false);
          setEndError(undefined);
          const at = Date.now();
          dispatch({ type: 'SERVER_ENDED', at, reason: serverEndReason(stateRef.current, at, row?.endReason) });
        })
        .catch(() => undefined)
        .finally(() => { inFlight = false; });
    };
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = streamApi.subscribeToMatch(matchId, check);
    } catch {
      // Realtime unavailable: the poll below still notices.
    }
    const timer = setInterval(check, PUBLISHER_TIMING.serverPollMs);
    check();
    return () => {
      active = false;
      clearInterval(timer);
      unsubscribe();
    };
  }, [followedStreamId, matchId]);

  // Leaving the screen while on air ends the stream (after confirmation).
  usePreventRemove(isStreamActive(state), ({ data }) => {
    confirmAction('End the stream?', 'Leaving this screen ends the live stream for everyone watching.', 'End stream', () => {
      ending.current = true;
      publisher.current?.stop();
      void endOnServer();
      navigation.dispatch(data.action);
    });
  });

  // Leaving after a failure, or after an end the server has not confirmed,
  // with the row still open: end it first. If that fails, explain and let them choose.
  const leavingOpenStream = streamOpen && (state.phase === 'FAILED' || state.phase === 'ENDED');
  usePreventRemove(leavingOpenStream, ({ data }) => {
    void endOnServer().then(ok => {
      if (ok) {
        navigation.dispatch(data.action);
        return;
      }
      confirmAction('The stream is still open', END_FAILED_MESSAGE, 'Leave anyway', () => navigation.dispatch(data.action), 'Stay');
    });
  });

  const applyDecision = useCallback((decision: QualityDecision) => {
    quality.current = decision.state;
    if (!decision.stepDownTo) return;
    const profile = QUALITY_PROFILES[decision.stepDownTo];
    publisher.current?.applyProfile(profile);
    dispatch({ type: 'PROFILE_CHANGED', profileId: profile.id });
    setNotice(`Switched to ${profile.label} to keep the stream going.`);
  }, []);

  const onPublisherEvent = useCallback((event: PublisherEvent) => {
    const at = Date.now();
    const onAir = stateRef.current.phase === 'LIVE';
    switch (event.type) {
      case 'connected':
        dispatch({ type: 'CONNECTED', at });
        quality.current = observeConnected(quality.current);
        return;
      case 'disconnected':
        dispatch({ type: 'CONNECTION_LOST', at, willRetry: event.willRetry });
        if (onAir) applyDecision(observeDrop(quality.current, at));
        return;
      case 'bitrate':
        setBitrate(event.bps);
        if (onAir) applyDecision(observeBitrate(quality.current, event.bps, at));
        return;
      case 'heat':
        setHeat(event.level);
        if (isStreamActive(stateRef.current)) applyDecision(observeHeat(quality.current, event.level, at));
        return;
      case 'error':
        dispatch({ type: 'FAIL', error: event.message, at });
    }
  }, [applyDecision]);

  const runChecks = async () => {
    dispatch({ type: 'CHECK' });
    try {
      const result = await requestPublisherPermissions();
      setPermissions(result);
      if (result.granted) dispatch({ type: 'CHECK_PASSED' });
      else dispatch({ type: 'CHECK_FAILED', error: 'Camera and microphone access are needed to stream. Allow them in Settings, then check again.' });
    } catch {
      dispatch({ type: 'CHECK_FAILED', error: 'Camera and microphone access could not be checked on this phone.' });
    }
  };

  const goLive = async () => {
    const at = Date.now();
    dispatch({ type: 'GO_LIVE', at });
    setNow(at);
    setNotice(undefined);
    quality.current = createQualityMonitor(state.profileId);
    try {
      const { stream: created, usage } = await streamApi.create({ matchId, visibility });
      stream.current = created;
      serverClosed.current = false;
      setStreamOpen(true);
      if (usage) dispatch({ type: 'USAGE', usage, at: Date.now() });
      if (stateRef.current.phase !== 'CONNECTING') {
        // Cancelled while the server was creating it: end it too.
        if (stateRef.current.stopRequested) void endOnServer();
        return;
      }
      // Credentials stay in this scope and the publisher's memory only.
      const credentials = await streamApi.credentials(created.id);
      if (stateRef.current.phase !== 'CONNECTING') return;
      publisher.current?.start({ rtmpsUrl: credentials.rtmpsUrl, streamKey: credentials.streamKey }, QUALITY_PROFILES[state.profileId]);
    } catch (error) {
      // Spend-control refusals fail with their own reason; nothing retries them automatically.
      const failure = streamFailure(error, stateRef.current.usage?.periodEndsAt);
      dispatch({ type: 'FAIL', error: failure.error, reason: failure.reason, at: Date.now() });
    }
  };

  const endStream = () => confirmAction('End the stream?', 'Viewers will see that the stream has ended. The recording will be available as a replay.', 'End stream', () => dispatch({ type: 'END', at: Date.now() }));

  // "End stream" retry after a failure; leaving afterwards is the streamer's choice.
  const retryEnd = () => { void endOnServer(); };

  const toggleMute = () => {
    publisher.current?.setMuted(!muted);
    setMuted(!muted);
  };

  if (state.phase === 'ENDED') {
    return <EndedSummary seconds={liveElapsedSeconds(state, now)} reason={state.endReason} periodEndsAt={state.usage?.periodEndsAt} profileId={state.profileId} endError={endError} streamOpen={streamOpen} onRetryEnd={retryEnd} onDone={() => router.back()} />;
  }

  const allowance = allowanceStatus(state, now);
  const lowBalance = allowanceWarning(allowance);

  if (production) {
    const live = state.phase === 'LIVE' || state.phase === 'RECONNECTING';
    const health = HEALTH[connectionHealth(state.profileId, bitrate, state.phase === 'RECONNECTING')];
    return <View style={styles.production}>
      <StatusBar hidden />
      <Publisher ref={publisher} profile={QUALITY_PROFILES[state.profileId]} onEvent={onPublisherEvent} style={StyleSheet.absoluteFill} />
      {score ? <StreamScoreBug snapshot={score} /> : null}
      <SafeAreaView style={styles.overlay} edges={['top', 'bottom', 'left', 'right']} pointerEvents="box-none">
        <View style={styles.topBar} pointerEvents="box-none">
          {live ? <View style={styles.liveBadge}><Text variant="overline" style={{ color: '#fff' }}>LIVE</Text><Text variant="mono" style={{ color: '#fff' }}>{formatClock(liveElapsedSeconds(state, now))}</Text></View>
            : <View style={styles.previewBadge}><Text variant="overline">{state.phase === 'READY' ? 'PREVIEW' : state.phase === 'CONNECTING' ? 'CONNECTING…' : 'ENDING…'}</Text></View>}
          {live ? <View style={styles.healthPill} accessibilityLabel={`${health.label}, ${formatBitrate(bitrate)}`}>
            <View style={[styles.dot, { backgroundColor: health.color }]} /><Text variant="caption">{formatBitrate(bitrate)}</Text>
          </View> : null}
          <View style={{ flex: 1 }} />
          {allowance && (live || state.phase === 'CONNECTING') ? <View style={styles.previewBadge}><Text variant="caption" tone="muted" style={allowance.low ? { color: colors.gold } : undefined}>{allowanceLabel(allowance)}</Text></View> : null}
          <View style={styles.previewBadge}><Text variant="caption">{QUALITY_PROFILES[state.profileId].label}</Text></View>
        </View>
        {live && lowBalance ? <Banner tone="gold" text={lowBalance} /> : null}
        {state.phase === 'RECONNECTING' ? <Banner tone="gold" text={`Reconnecting… ${reconnectSecondsLeft(state, now)}s left before the stream stops`} /> : null}
        {heat === 'HOT' ? <Banner tone="danger" text="Phone is hot. Quality was lowered; keep it out of direct sun." /> : heat === 'WARM' ? <Banner tone="gold" text="Phone is getting warm." /> : null}
        {notice ? <Banner tone="gold" text={notice} /> : null}
        {Platform.OS === 'ios' && live ? <Banner tone="muted" text="Keep SportStage open. iPhone stops streaming when the app is in the background." /> : null}
        <View style={{ flex: 1 }} pointerEvents="none" />
        <View style={[styles.controls, score ? styles.controlsAboveScore : null]}>
          {state.phase === 'READY' ? <>
            <Button title="Cancel" variant="secondary" onPress={() => router.back()} />
            <Button title="Go live" onPress={() => void goLive()} />
          </> : live ? <>
            <RoundButton label={muted ? 'Unmute microphone' : 'Mute microphone'} text={muted ? 'Unmute' : 'Mute'} active={muted} onPress={toggleMute} />
            <RoundButton label="Flip camera" text="Flip" onPress={() => publisher.current?.switchCamera()} />
            <Button title="End stream" variant="danger" onPress={endStream} />
          </> : state.phase === 'CONNECTING' ? <Button title="Cancel" variant="secondary" onPress={() => dispatch({ type: 'END', at: Date.now() })} /> : null}
        </View>
      </SafeAreaView>
    </View>;
  }

  const wasLive = state.phase === 'FAILED' && state.liveSince !== undefined;
  const checking = state.phase === 'CHECKING';
  return <SafeAreaView style={styles.page} edges={['top', 'left', 'right']}>
    <WricketHeader title="Go live" onBack={() => router.back()} />
    <ScrollView contentContainerStyle={styles.setup}>
      <View>
        <Text variant="overline" tone="muted">LIVE VIDEO</Text>
        <Text variant="h1" style={{ marginTop: 8 }}>Stream this match.</Text>
        <Text tone="muted" style={{ marginTop: 8 }}>Point this phone at the ground. SportStage viewers see the video with the live score on top. Use a second phone for scoring.</Text>
      </View>

      {state.phase === 'FAILED' ? <Card style={styles.dangerCard}>
        <Text variant="overline" style={{ color: colors.danger }}>{failureTitle(state.endReason, wasLive)}</Text>
        <Text style={{ marginTop: 8 }}>{state.error}</Text>
        {endError ? <Text tone="danger" style={{ marginTop: 8 }}>{endError}</Text> : null}
        <View style={[styles.row, { marginTop: 14 }]}>
          {canRetry(state) ? <Button title="Try again" onPress={() => dispatch({ type: 'RESET' })} /> : null}
          {streamOpen ? <Button title="End stream" variant="secondary" onPress={retryEnd} /> : null}
        </View>
      </Card> : null}

      <Section title="Who can watch">
        {tournamentMatch === undefined ? <Text tone="muted">Loading match…</Text>
          : visibilityOptions(tournamentMatch).map(option => <Choice key={option.value} title={option.title} detail={option.detail} selected={visibility === option.value} onPress={() => setVisibility(option.value)} />)}
      </Section>

      <Section title="Quality">
        {PROFILE_ORDER.map(id => <Choice key={id} title={QUALITY_PROFILES[id].label} detail={id === 'STANDARD' ? 'Good 4G or Wi-Fi' : id === 'DATA_SAVER' ? 'Weak upload or limited data' : 'Very poor network'} selected={state.profileId === id} onPress={() => dispatch({ type: 'SELECT_PROFILE', profileId: id })} />)}
        <Text variant="caption" tone="muted">If the connection struggles, quality steps down automatically. It never steps back up during a stream.</Text>
      </Section>

      <Section title="Before you go live">
        <Check ok={permissions?.granted} title="Camera and microphone" detail={permissions === undefined ? 'Checked when you continue' : permissions.granted ? 'Allowed' : 'Not allowed. Open Settings to allow them.'} />
        {permissions?.notifications === 'denied' ? <Check ok={false} title="Notifications" detail="Allow notifications so Android keeps the stream running if the screen locks." /> : null}
        <Check title="Battery" detail="Above 30%, or plug in a charger or power bank." />
        <Check title="Scoring" detail="Keep scoring on a second phone. This phone streams only." />
        {Platform.OS === 'ios' ? <Check title="Stay in the app" detail="iPhone stops streaming when SportStage goes to the background." /> : null}
        {permissions && !permissions.granted ? <Button title="Open Settings" variant="secondary" onPress={() => void Linking.openSettings()} /> : null}
      </Section>

      <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: consent }} accessibilityLabel="I have permission to stream the people in this match" onPress={() => setConsent(!consent)} style={[styles.consent, consent && styles.consentOn]}>
        <View style={[styles.box, consent && styles.boxOn]}>{consent ? <DesignIcon name="check" size={14} color={colors.accentInk} /> : null}</View>
        <View style={{ flex: 1 }}>
          <Text variant="bodyStrong">I have permission to stream the people in this match</Text>
          <Text variant="caption" tone="muted" style={{ marginTop: 4 }}>Players may include minors. Only stream with the organiser&apos;s and participants&apos; agreement.</Text>
        </View>
      </Pressable>

      <Button title={checking ? 'Checking…' : 'Continue to preview'} loading={checking} disabled={!consent || checking || tournamentMatch === undefined || state.phase === 'FAILED'} onPress={() => void runChecks()} fullWidth />
    </ScrollView>
  </SafeAreaView>;
}

function EndedSummary({ seconds, reason, periodEndsAt, profileId, endError, streamOpen, onRetryEnd, onDone }: {
  seconds: number; reason?: PublisherEndReason; periodEndsAt?: string; profileId: QualityProfileId; endError?: string; streamOpen: boolean; onRetryEnd: () => void; onDone: () => void;
}) {
  const copy = endedCopy(reason, periodEndsAt, Date.now());
  return <SafeAreaView style={styles.page} edges={['top', 'left', 'right', 'bottom']}>
    <ScrollView contentContainerStyle={styles.setup}>
      <Text variant="overline" tone="muted" style={copy.detail ? { color: colors.gold } : undefined}>{copy.overline}</Text>
      <Text variant="h1">Thanks for streaming.</Text>
      {copy.detail ? <Text>{copy.detail}</Text> : null}
      <Card>
        <Row label="Time live" value={formatClock(seconds)} />
        <Row label="Quality at the end" value={QUALITY_PROFILES[profileId].label} />
      </Card>
      <Text tone="muted">The replay will be ready on the match page in a few minutes.</Text>
      {endError ? <Text tone="danger">{endError}</Text> : null}
      {streamOpen && endError ? <Button title="End stream" variant="secondary" onPress={onRetryEnd} fullWidth /> : null}
      <Button title="Done" onPress={onDone} fullWidth />
    </ScrollView>
  </SafeAreaView>;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <View style={{ gap: 8 }}><Text variant="overline" tone="muted">{title}</Text>{children}</View>;
}

function Choice({ title, detail, selected, onPress }: { title: string; detail: string; selected: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="radio" accessibilityLabel={title} accessibilityState={{ checked: selected }} onPress={onPress} style={[styles.choice, selected && styles.choiceOn]}>
    <View style={{ flex: 1 }}><Text variant="bodyStrong">{title}</Text><Text variant="caption" tone="muted" style={{ marginTop: 2 }}>{detail}</Text></View>
    {selected ? <DesignIcon name="check" color={colors.accent} /> : null}
  </Pressable>;
}

function Check({ ok, title, detail }: { ok?: boolean; title: string; detail: string }) {
  const color = ok === undefined ? colors.textMuted : ok ? colors.accent : colors.danger;
  return <View style={styles.check}>
    <DesignIcon name={ok === false ? 'close' : ok ? 'check' : 'info'} size={16} color={color} />
    <View style={{ flex: 1 }}><Text variant="bodyStrong">{title}</Text><Text variant="caption" tone="muted">{detail}</Text></View>
  </View>;
}

function Row({ label, value }: { label: string; value: string }) {
  return <View style={styles.summaryRow}><Text tone="muted">{label}</Text><Text variant="mono">{value}</Text></View>;
}

function Banner({ text, tone }: { text: string; tone: 'gold' | 'danger' | 'muted' }) {
  const color = tone === 'gold' ? colors.gold : tone === 'danger' ? colors.danger : colors.text;
  return <View style={styles.banner} accessibilityLiveRegion="polite"><Text variant="caption" style={{ color }}>{text}</Text></View>;
}

function RoundButton({ label, text, active = false, onPress }: { label: string; text: string; active?: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: active }} onPress={onPress} style={[styles.round, active && styles.roundOn]}>
    <Text variant="bodyStrong" style={{ color: active ? colors.accentInk : colors.text }}>{text}</Text>
  </Pressable>;
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.bg },
  padded: { padding: 18 },
  setup: { padding: 18, gap: 22, paddingBottom: 48, width: '100%', maxWidth: 720, alignSelf: 'center' },
  row: { flexDirection: 'row', gap: 10, flexWrap: 'wrap' },
  dangerCard: { backgroundColor: '#2c1e1b', borderColor: '#70493f' },
  choice: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 13, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: 10, backgroundColor: colors.surface },
  choiceOn: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  check: { flexDirection: 'row', gap: 10, alignItems: 'flex-start', paddingVertical: 6 },
  consent: { flexDirection: 'row', gap: 12, padding: 14, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: 12, backgroundColor: colors.surface },
  consentOn: { borderColor: colors.accent },
  box: { width: 22, height: 22, borderRadius: 6, borderWidth: 1, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  boxOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  summaryRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 10 },
  production: { flex: 1, backgroundColor: '#000' },
  overlay: { ...StyleSheet.absoluteFillObject, padding: 12, gap: 8 },
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  liveBadge: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: '#d92d20' },
  previewBadge: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: 'rgba(11,16,14,0.72)' },
  healthPill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: 'rgba(11,16,14,0.72)' },
  dot: { width: 8, height: 8, borderRadius: 4 },
  banner: { alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: 'rgba(11,16,14,0.8)', maxWidth: 520 },
  controls: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 10 },
  controlsAboveScore: { marginBottom: 44 },
  round: { minWidth: 64, height: 48, paddingHorizontal: 14, borderRadius: 24, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(11,16,14,0.8)', borderWidth: 1, borderColor: colors.borderStrong },
  roundOn: { backgroundColor: colors.accent, borderColor: colors.accent },
});
