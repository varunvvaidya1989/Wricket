import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Alert, Linking, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useNavigation, usePreventRemove } from '@react-navigation/native';
import { useRouter, type Href } from 'expo-router';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import * as ScreenOrientation from 'expo-screen-orientation';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { DesignIcon } from '@/components/wricket/ui/DesignIcon';
import { Text } from '@/components/wricket/ui/Text';
import { WricketHeader } from '@/components/wricket/ui/WricketHeader';
import { QUALITY_PROFILES, type MatchStream, type QualityProfileId, type StreamProvider, type StreamSport, type StreamVisibility, type YouTubeConnection } from '@/lib/streaming/contract';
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
  allowedProfile,
  connectionHealth,
  createQualityMonitor,
  encoderProfile,
  observeBitrate,
  observeConnected,
  observeDrop,
  observeHeat,
  observeNetwork,
  selectInitialProfile,
  selectableProfiles,
  type HeatLevel,
  type NetworkKind,
  type QualityDecision,
} from '@/lib/streaming/qualitySelection';
import { StreamApiError, streamApi } from '@/lib/streaming/streamApi';
import { youtubeConnectionApi } from '@/lib/streaming/youtubeConnectionApi';
import { getMatch } from '@/lib/wricket/db/repo';
import { colors } from '@/lib/wricket/presentation/design';

import { Publisher, publisherSupported, requestPublisherPermissions } from './Publisher';
import { PublisherUnavailable } from './PublisherUnavailable';
import {
  SMOOTH_60_NOTE,
  allowanceLabel,
  allowanceWarning,
  defaultSportVisibility,
  defaultVisibility,
  describeStreamFailure,
  endedCopy,
  failureTitle,
  formatBitrate,
  formatClock,
  framingTips,
  goLiveBackPath,
  goLiveCopy,
  qualityDetail,
  sportVisibilityOptions,
  visibilityOptions,
  type VisibilityOption,
} from './publisherLogic';
import { loadSportMatchAudience } from './sportMatchAudience';
import type { PublisherEvent, PublisherHandle, PublisherPermissions } from './types';
import { YouTubeGoLiveSection } from './YouTubeGoLiveSection';
import {
  DEFAULT_YOUTUBE_CHOICE,
  YOUTUBE_ENCODER_NOTE,
  buildCreateRequest,
  createdProvider,
  membersOnlyVisibility,
  requestedProvider,
  youtubeDestination,
  youtubeLiveNotice,
  youtubeSetupMissing,
  type YouTubeChoice,
} from './youtubeGoLive';
import { BurnInOverlay } from '@/components/streaming/burnIn/BurnInOverlay';
import { burnInLabels } from '@/components/streaming/burnIn/burnInLabels';
import { BURN_IN_DEFAULT_ON, BURN_IN_DETAIL, BURN_IN_TITLE, burnInActive, burnInOffered } from '@/components/streaming/burnIn/burnInSetting';
import { RacquetScoreBug } from '@/components/streaming/RacquetScoreBug';
import { StreamScoreBug } from '@/components/streaming/StreamScoreBug';
import { useLiveScoreSnapshot } from '@/components/streaming/useLiveScoreSnapshot';
import { useRacquetScoreSnapshot } from '@/lib/streaming/useRacquetScoreSnapshot';

const KEEP_AWAKE_TAG = 'sportstage-live-stream';
const HEALTH = {
  GOOD: { label: 'Strong connection', color: colors.accent },
  FAIR: { label: 'Weak connection', color: colors.gold },
  POOR: { label: 'Poor connection', color: colors.danger },
} as const;

const END_FAILED_MESSAGE = 'This phone has stopped streaming, but SportStage could not mark the stream as ended, so viewers may still see it as live. Check your connection and tap End stream to try again.';

function confirmAction(title: string, message: string, confirmLabel: string, onConfirm: () => void, cancelLabel = 'Keep streaming', destructive = true) {
  if (Platform.OS === 'web') {
    if (globalThis.confirm(`${title}\n\n${message}`)) onConfirm();
    return;
  }
  Alert.alert(title, message, [
    { text: cancelLabel, style: 'cancel' },
    { text: confirmLabel, style: destructive ? 'destructive' : 'default', onPress: onConfirm },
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
 * The caller has already checked isLiveVideoEnabled() and, for racquet
 * sports, isStreamingSport(sport). `matchId` is the match in its own sport:
 * public.matches for CRICKET, public.sport_scoring_matches otherwise.
 */
export function GoLiveScreen({ matchId, sport = 'CRICKET' }: { matchId: string; sport?: StreamSport }) {
  if (!publisherSupported) {
    const backPath = goLiveBackPath(sport, matchId);
    return <SafeAreaView style={styles.page} edges={['top', 'left', 'right']}>
      <WricketHeader title="Go live" backTo={(backPath ?? '/wricket') as Href} />
      <View style={styles.padded}><PublisherUnavailable /></View>
    </SafeAreaView>;
  }
  return <GoLiveFlow matchId={matchId} sport={sport} />;
}

function GoLiveFlow({ matchId, sport }: { matchId: string; sport: StreamSport }) {
  const router = useRouter();
  const navigation = useNavigation();
  const cricket = sport === 'CRICKET';
  const backPath = goLiveBackPath(sport, matchId);
  const copy = goLiveCopy(sport);
  const tips = framingTips(sport);
  const [state, dispatch] = useReducer(publisherReducer, undefined, () => createPublisherState(selectInitialProfile()));
  const [audienceOptions, setAudienceOptions] = useState<VisibilityOption[]>();
  const [visibility, setVisibility] = useState<StreamVisibility>('TOURNAMENT');
  // Wi-Fi as far as this phone knows: confirmed by the streamer before going
  // live (no pre-live network API), corrected by the publisher's network events.
  const [network, setNetwork] = useState<NetworkKind>('UNKNOWN');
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
  // YouTube (PUBLIC audiences only). The streamer's own connection is a hint
  // for the destination; the server decides and may refuse (YOUTUBE_UNAVAILABLE).
  const [youtubeConnection, setYouTubeConnection] = useState<YouTubeConnection>();
  const [youtubeChoice, setYouTubeChoice] = useState<YouTubeChoice>(DEFAULT_YOUTUBE_CHOICE);
  const [youtubeRefused, setYouTubeRefused] = useState(false);
  // Provider of the created stream: drives the encoder (YouTube: 2 s keyframes, 3 Mbps at 720p).
  const [liveProvider, setLiveProvider] = useState<StreamProvider>();
  const providerRef = useRef<StreamProvider>('CLOUDFLARE');

  useEffect(() => { stateRef.current = state; }, [state]);

  // status() (youtube-connect) carries serviceAvailable/fallbackAvailable; the RPC cannot.
  useEffect(() => {
    let active = true;
    void youtubeConnectionApi.status()
      .then(connection => { if (active) setYouTubeConnection(connection); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);
  const youtubeTarget = youtubeDestination(youtubeConnection);
  const provider = requestedProvider(visibility, youtubeChoice, youtubeTarget);
  const encodeProvider = liveProvider ?? provider;
  useEffect(() => { providerRef.current = encodeProvider; }, [encodeProvider]);
  const membersOnly = membersOnlyVisibility(audienceOptions);
  const switchToMembersOnly = membersOnly ? () => {
    setVisibility(membersOnly);
    setYouTubeRefused(false);
    if (stateRef.current.phase === 'FAILED') dispatch({ type: 'RESET' });
  } : undefined;
  // Scored on another phone; shown over the camera so the streamer sees what viewers see.
  const score = useLiveScoreSnapshot(cricket ? matchId : undefined);
  const racquetScore = useRacquetScoreSnapshot(cricket ? undefined : matchId, sport).score;
  const hasScore = Boolean(cricket ? score : racquetScore);
  // Phase 2: score drawn into the video (Android + forked publisher). Team/side names only.
  const [overlaySupport, setOverlaySupport] = useState<boolean>();
  const [burnInChoice, setBurnInChoice] = useState(BURN_IN_DEFAULT_ON);
  const burnIn = burnInActive(Platform.OS, overlaySupport, burnInChoice);
  const burnInContent = useMemo(() => {
    if (cricket) return score ? burnInLabels({ kind: 'CRICKET', snapshot: score }) : undefined;
    return racquetScore ? burnInLabels({ kind: 'RACQUET', snapshot: racquetScore }) : undefined;
  }, [cricket, score, racquetScore]);
  const overlayTarget = useCallback(() => publisher.current, []);

  useEffect(() => {
    let active = true;
    if (cricket) {
      // Audience default: tournament members for tournament matches, otherwise public.
      void getMatch(matchId).then(match => {
        if (!active) return;
        setAudienceOptions(visibilityOptions(Boolean(match?.tournamentId)));
        setVisibility(defaultVisibility(match?.tournamentId));
      }).catch(() => { if (active) setAudienceOptions(visibilityOptions(true)); });
    } else {
      // Racquet sports: public competition → PUBLIC, private competition → TOURNAMENT,
      // friendly → TOURNAMENT only. Unreadable match: the narrowest choice.
      void loadSportMatchAudience(matchId).then(audience => {
        if (!active) return;
        setAudienceOptions(sportVisibilityOptions(sport, audience));
        setVisibility(defaultSportVisibility(sport, audience));
      }).catch(() => {
        if (!active) return;
        const fallback = { friendly: true, competitionPublic: false };
        setAudienceOptions(sportVisibilityOptions(sport, fallback));
        setVisibility(defaultSportVisibility(sport, fallback));
      });
    }
    return () => { active = false; };
  }, [cricket, matchId, sport]);

  // Leave the screen: back in history, else the sport's score screen (cricket: back as before).
  const leave = useCallback(() => {
    if (backPath && !router.canGoBack()) router.replace(backPath as Href);
    else router.back();
  }, [backPath, router]);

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
      unsubscribe = streamApi.subscribeToMatch(matchId, check, sport);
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
  }, [followedStreamId, matchId, sport]);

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
    const profile = encoderProfile(decision.stepDownTo, providerRef.current);
    publisher.current?.applyProfile(profile);
    dispatch({ type: 'PROFILE_CHANGED', profileId: profile.id });
    setNotice(`Switched to ${profile.label} to keep the stream going.`);
  }, []);

  // A stale Smooth 60 choice (phone left Wi-Fi) falls back to Standard before going live.
  useEffect(() => {
    if (!['IDLE', 'CHECKING', 'READY'].includes(state.phase)) return;
    const allowed = allowedProfile(sport, network, state.profileId, Platform.OS);
    if (allowed !== state.profileId) dispatch({ type: 'SELECT_PROFILE', profileId: allowed });
  }, [network, sport, state.phase, state.profileId]);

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
        if (onAir) applyDecision(observeBitrate(quality.current, event.bps, at, providerRef.current));
        return;
      case 'heat':
        setHeat(event.level);
        if (isStreamActive(stateRef.current)) applyDecision(observeHeat(quality.current, event.level, at));
        return;
      case 'network':
        setNetwork(event.kind);
        if (isStreamActive(stateRef.current)) applyDecision(observeNetwork(quality.current, event.kind, at));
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
    setYouTubeRefused(false);
    setLiveProvider(undefined);
    quality.current = createQualityMonitor(state.profileId);
    try {
      // Without YouTube, requests stay exactly as before (cricket omits sport).
      const request = buildCreateRequest({ matchId, sport, visibility, provider, choice: youtubeChoice, burnedInScore: burnIn });
      const { stream: created, usage } = await streamApi.create(request);
      stream.current = created;
      const usedProvider = createdProvider(created);
      providerRef.current = usedProvider;
      setLiveProvider(usedProvider);
      const youtubeNotice = youtubeLiveNotice(created);
      if (youtubeNotice) setNotice(youtubeNotice);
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
      publisher.current?.start({ rtmpsUrl: credentials.rtmpsUrl, streamKey: credentials.streamKey }, encoderProfile(state.profileId, usedProvider));
    } catch (error) {
      // Spend-control refusals fail with their own reason; nothing retries them automatically.
      // YouTube refusals show the server's message, with a members-only alternative.
      if (error instanceof StreamApiError && error.code === 'YOUTUBE_UNAVAILABLE') setYouTubeRefused(true);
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

  // Racquet sports also list Smooth 60 fps: opt-in, and only once the streamer confirms Wi-Fi.
  const qualityChoices = selectableProfiles(sport, network === 'CELLULAR' ? 'CELLULAR' : 'WIFI', Platform.OS);
  const chooseProfile = (id: QualityProfileId) => {
    if (id !== 'SMOOTH_60' || network === 'WIFI') {
      dispatch({ type: 'SELECT_PROFILE', profileId: id });
      return;
    }
    confirmAction(
      'Use Smooth 60 fps?',
      `Only use it on Wi-Fi. ${SMOOTH_60_NOTE}`,
      'On Wi-Fi, use it',
      () => {
        setNetwork('WIFI');
        dispatch({ type: 'SELECT_PROFILE', profileId: 'SMOOTH_60' });
      },
      'Not on Wi-Fi',
      false,
    );
  };

  if (state.phase === 'ENDED') {
    return <EndedSummary youtube={liveProvider === 'YOUTUBE'} seconds={liveElapsedSeconds(state, now)} reason={state.endReason} periodEndsAt={state.usage?.periodEndsAt} profileId={state.profileId} endError={endError} streamOpen={streamOpen} onRetryEnd={retryEnd} onDone={leave} />;
  }

  const allowance = allowanceStatus(state, now);
  const lowBalance = allowanceWarning(allowance);

  if (production) {
    const live = state.phase === 'LIVE' || state.phase === 'RECONNECTING';
    const health = HEALTH[connectionHealth(state.profileId, bitrate, state.phase === 'RECONNECTING', encodeProvider)];
    return <View style={styles.production}>
      <StatusBar hidden />
      <Publisher ref={publisher} profile={encoderProfile(state.profileId, encodeProvider)} onEvent={onPublisherEvent} onOverlaySupport={setOverlaySupport} style={StyleSheet.absoluteFill} />
      <BurnInOverlay labels={burnInContent} active={burnIn} target={overlayTarget} />
      {/* With burn-in the bar is in the camera preview itself, so the React bar is hidden. */}
      {!burnIn && cricket && score ? <StreamScoreBug snapshot={score} /> : null}
      {!burnIn && !cricket && racquetScore ? <View style={styles.racquetBug} pointerEvents="none"><RacquetScoreBug score={racquetScore} /></View> : null}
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
        <View style={[styles.controls, hasScore ? (cricket ? styles.controlsAboveScore : styles.controlsAboveRacquetScore) : null]}>
          {state.phase === 'READY' ? <>
            <Button title="Cancel" variant="secondary" onPress={leave} />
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
  const youtubeMissing = youtubeSetupMissing(provider, youtubeChoice);
  const checking = state.phase === 'CHECKING';
  return <SafeAreaView style={styles.page} edges={['top', 'left', 'right']}>
    {cricket ? <WricketHeader title="Go live" onBack={() => router.back()} /> : <WricketHeader title="Go live" backTo={backPath as Href} onBack={leave} />}
    <ScrollView contentContainerStyle={styles.setup}>
      <View>
        <Text variant="overline" tone="muted">LIVE VIDEO</Text>
        <Text variant="h1" style={{ marginTop: 8 }}>Stream this match.</Text>
        <Text tone="muted" style={{ marginTop: 8 }}>{copy.intro}</Text>
      </View>

      {state.phase === 'FAILED' ? <Card style={styles.dangerCard}>
        <Text variant="overline" style={{ color: colors.danger }}>{failureTitle(state.endReason, wasLive)}</Text>
        <Text style={{ marginTop: 8 }}>{state.error}</Text>
        {endError ? <Text tone="danger" style={{ marginTop: 8 }}>{endError}</Text> : null}
        <View style={[styles.row, { marginTop: 14 }]}>
          {canRetry(state) ? <Button title="Try again" onPress={() => { setYouTubeRefused(false); setLiveProvider(undefined); dispatch({ type: 'RESET' }); }} /> : null}
          {youtubeRefused && !streamOpen && switchToMembersOnly ? <Button title="Stream to members only" variant="secondary" onPress={switchToMembersOnly} /> : null}
          {streamOpen ? <Button title="End stream" variant="secondary" onPress={retryEnd} /> : null}
        </View>
      </Card> : null}

      <Section title="Who can watch">
        {audienceOptions === undefined ? <Text tone="muted">Loading match…</Text>
          : audienceOptions.map(option => <Choice key={option.value} title={option.title} detail={option.detail} selected={visibility === option.value} onPress={() => setVisibility(option.value)} />)}
      </Section>

      {visibility === 'PUBLIC' && audienceOptions !== undefined ? <YouTubeGoLiveSection destination={youtubeTarget} choice={youtubeChoice} onChange={setYouTubeChoice} onMembersOnly={switchToMembersOnly} /> : null}

      {tips.length ? <Section title="Set up the camera">
        {tips.map(tip => <Check key={tip} title={tip} />)}
      </Section> : null}

      <Section title="Quality">
        {qualityChoices.map(id => <Choice key={id} title={QUALITY_PROFILES[id].label} detail={qualityDetail(id)} selected={state.profileId === id} onPress={() => chooseProfile(id)} />)}
        {state.profileId === 'SMOOTH_60' ? <Text variant="caption" style={{ color: colors.gold }}>{SMOOTH_60_NOTE}</Text> : null}
        {provider === 'YOUTUBE' ? <Text variant="caption" tone="muted">{YOUTUBE_ENCODER_NOTE}</Text> : null}
        {burnInOffered(Platform.OS, overlaySupport) ? <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: burnInChoice }} accessibilityLabel={BURN_IN_TITLE} onPress={() => setBurnInChoice(!burnInChoice)} style={[styles.choice, burnInChoice && styles.choiceOn]}>
          <View style={{ flex: 1 }}><Text variant="bodyStrong">{BURN_IN_TITLE}</Text><Text variant="caption" tone="muted" style={{ marginTop: 2 }}>{BURN_IN_DETAIL}</Text></View>
          {burnInChoice ? <DesignIcon name="check" color={colors.accent} /> : null}
        </Pressable> : null}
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
          <Text variant="caption" tone="muted" style={{ marginTop: 4 }}>{copy.consentDetail}</Text>
        </View>
      </Pressable>

      {youtubeMissing && consent ? <Text variant="caption" style={{ color: colors.gold }}>{youtubeMissing}</Text> : null}
      <Button title={checking ? 'Checking…' : 'Continue to preview'} loading={checking} disabled={!consent || Boolean(youtubeMissing) || checking || audienceOptions === undefined || state.phase === 'FAILED'} onPress={() => void runChecks()} fullWidth />
    </ScrollView>
  </SafeAreaView>;
}

function EndedSummary({ youtube = false, seconds, reason, periodEndsAt, profileId, endError, streamOpen, onRetryEnd, onDone }: {
  youtube?: boolean; seconds: number; reason?: PublisherEndReason; periodEndsAt?: string; profileId: QualityProfileId; endError?: string; streamOpen: boolean; onRetryEnd: () => void; onDone: () => void;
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
      <Text tone="muted">{youtube ? 'The recording stays public on YouTube and will be on the match page in a few minutes.' : 'The replay will be ready on the match page in a few minutes.'}</Text>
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

function Check({ ok, title, detail }: { ok?: boolean; title: string; detail?: string }) {
  const color = ok === undefined ? colors.textMuted : ok ? colors.accent : colors.danger;
  return <View style={styles.check}>
    <DesignIcon name={ok === false ? 'close' : ok ? 'check' : 'info'} size={16} color={color} />
    <View style={{ flex: 1 }}><Text variant="bodyStrong">{title}</Text>{detail ? <Text variant="caption" tone="muted">{detail}</Text> : null}</View>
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
  controlsAboveRacquetScore: { marginBottom: 72 },
  racquetBug: { position: 'absolute', left: 12, right: 12, bottom: 12, alignItems: 'flex-start' },
  round: { minWidth: 64, height: 48, paddingHorizontal: 14, borderRadius: 24, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(11,16,14,0.8)', borderWidth: 1, borderColor: colors.borderStrong },
  roundOn: { backgroundColor: colors.accent, borderColor: colors.accent },
});
