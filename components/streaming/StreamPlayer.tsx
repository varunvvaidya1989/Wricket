import { useEvent, useEventListener } from 'expo';
import { useVideoPlayer, VideoView } from 'expo-video';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, StyleSheet, View } from 'react-native';

import { useAuth } from '@/components/providers/AuthProvider';
import { LivePill } from '@/components/wricket/broadcast/BroadcastGraphics';
import { Button } from '@/components/wricket/ui/Button';
import { Text } from '@/components/wricket/ui/Text';
import { isLiveVideoEnabled, requiresSignedPlayback, type MatchStream, type RacquetScoreSnapshot } from '@/lib/streaming/contract';
import { DEFAULT_SPOILER_DELAY_MS, resolveSpoilerDelay, smoothDelayMs, type LatencySample } from '@/lib/streaming/spoilerGuard';
import { colors, fonts } from '@/lib/wricket/presentation/design';

import { RacquetScoreBug } from './RacquetScoreBug';
import { signedPlaybackKind, withSignedSource } from './signedPlayback';
import { StreamReportSheet } from './StreamReportSheet';
import { canReportStream } from './streamReport';
import { StreamScoreBug, useSpoilerGuardedSnapshot } from './StreamScoreBug';
import { useSignedPlayback } from './useSignedPlayback';
import { YouTubePlayer } from './YouTubePlayer';
import {
  GOOGLE_PRIVACY_URL, YOUTUBE_PLAYER_MIN_SIZE, YOUTUBE_TERMS_URL, youtubeHold, youtubeSpoilerDelayMs, youtubeViewState,
  type YouTubePlayerErrorKind, type YouTubePlayerEvent,
} from './youtubeEmbed';
import { streamViewState, videoFrameShape, type ScoreBugSnapshot, type VideoFrameShape } from './streamViewModel';

/** How often a stalled player is reloaded while the stream is reconnecting. */
const PLAYER_RETRY_MS = 8_000;

/** Web plays HLS only where the browser does (Safari, Android Chrome, recent desktop Chrome/Edge). */
function browserPlaysHls(): boolean {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return true;
  return document.createElement('video').canPlayType('application/vnd.apple.mpegurl') !== '';
}

/** Score over the video: the cricket bar or the racquet-sport bar. */
export type StreamOverlayScore = ScoreBugSnapshot | RacquetScoreSnapshot;

function isRacquetScore(score: StreamOverlayScore): score is RacquetScoreSnapshot {
  return (score as { kind?: string }).kind === 'RACQUET';
}

/** What a screen needs to hold its own panels back in step with the video (spoiler guard). */
export interface StreamPlaybackSync {
  /** Current spoiler delay (measured or default; YouTube: fixed per latency mode). */
  delayMs: number;
  /** True while nothing new may be released (paused, buffering, reconnecting). */
  hold: boolean;
  /** True while the live picture (with its score) is on screen. */
  live: boolean;
}

export interface StreamPlayerProps {
  stream: MatchStream; score?: StreamOverlayScore; onRetry: () => void; onClose?: () => void;
  guardScore?: boolean; panelsSynced?: boolean; onSync?: (sync: StreamPlaybackSync) => void;
}

/**
 * Live (or replay) video for a match: 16:9, fullscreen and picture-in-picture,
 * with the spoiler-guarded score bug over the live picture and clear states
 * for starting, reconnecting, ended and unavailable.
 *
 * `guardScore={false}`: the caller passes a score it has already guarded
 * (or the viewer chose "Show live score"). `onSync` reports the delay so a
 * screen can hold its panels back too; `panelsSynced` changes the caption to say so.
 *
 * YouTube streams (`provider === 'YOUTUBE'`) use the YouTube player instead,
 * with the score bar below it (nothing may cover YouTube's player) and a fixed
 * spoiler delay per latency mode; Cloudflare streams are unchanged.
 */
export function StreamPlayer(props: StreamPlayerProps) {
  if (props.stream.provider === 'YOUTUBE') {
    return <YouTubeStreamPlayer key={`${props.stream.id}:${props.stream.youtube?.videoId ?? ''}`} {...props} />;
  }
  return <CloudflareStreamPlayer {...props} />;
}

function CloudflareStreamPlayer({ stream, score, onRetry, onClose, guardScore = true, panelsSynced = false, onSync }: StreamPlayerProps) {
  const hlsSupported = useMemo(browserPlaysHls, []);
  const [playerError, setPlayerError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [shape, setShape] = useState<VideoFrameShape>(() => videoFrameShape(undefined));
  const [delay, setDelay] = useState<{ ms: number; measured: boolean }>({ ms: DEFAULT_SPOILER_DELAY_MS, measured: false });
  const auth = useAuth();
  const [reportOpen, setReportOpen] = useState(false);
  const canReport = canReportStream({ liveVideoEnabled: isLiveVideoEnabled(), signedIn: Boolean(auth.session) });
  const baseView = streamViewState(stream, { playerError, hlsSupported });
  // Non-public streams play a short-lived signed URL from stream-playback, never the stored one.
  const signedRequired = requiresSignedPlayback(stream.visibility);
  const signed = useSignedPlayback(stream.id, signedRequired ? signedPlaybackKind(baseView) : undefined);
  const view = signedRequired ? withSignedSource(baseView, signed.state) : baseView;
  const sourceKey = `${view.source}#${attempt}`;
  // Signed URL: the first player error asks for a fresh URL (once per source) before giving up.
  const handledErrorFor = useRef<string | undefined>(undefined);
  const { onPlayerError: refreshSignedAfterError, onPlaying: signedPlaying } = signed;
  const onSignedPlayerError = useCallback(() => {
    if (handledErrorFor.current === sourceKey) return;
    handledErrorFor.current = sourceKey;
    if (!refreshSignedAfterError()) setPlayerError(true);
  }, [refreshSignedAfterError, sourceKey]);
  useEffect(() => { if (signedRequired && playing) signedPlaying(); }, [playing, signedPlaying, signedRequired]);

  // Reload the player when the feed comes back after a drop that stalled or broke it.
  const previousStatus = useRef(stream.status);
  const healthy = useRef({ playing, playerError });
  healthy.current = { playing, playerError };
  useEffect(() => {
    if (previousStatus.current === 'RECONNECTING' && stream.status === 'LIVE' && (healthy.current.playerError || !healthy.current.playing)) {
      setPlayerError(false);
      setAttempt(value => value + 1);
    }
    previousStatus.current = stream.status;
  }, [stream.status]);

  // Server status can lag the picture: while it says reconnecting but the player
  // has stalled, reload the player every few seconds so video resumes by itself.
  const reconnectingStalled = stream.status === 'RECONNECTING' && !playing;
  useEffect(() => {
    if (!reconnectingStalled) return;
    const timer = setInterval(() => { setPlayerError(false); setAttempt(value => value + 1); }, PLAYER_RETRY_MS);
    return () => clearInterval(timer);
  }, [reconnectingStalled]);

  const onLatency = useCallback((sample: LatencySample) => {
    const next = resolveSpoilerDelay(sample);
    setDelay(current => {
      const ms = Math.round(next.source === 'measured' ? smoothDelayMs(current.measured ? current.ms : undefined, next.delayMs) : DEFAULT_SPOILER_DELAY_MS);
      return ms === current.ms && current.measured === (next.source === 'measured') ? current : { ms, measured: next.source === 'measured' };
    });
  }, []);

  const hold = !playing || view.kind !== 'live';
  // Score drawn into the video by the streaming phone: never draw a second bar.
  const overlayScore = view.showScoreBug && !stream.burnedInScore;
  const guardedScore = useSpoilerGuardedSnapshot<StreamOverlayScore>(overlayScore && guardScore ? score : undefined, delay.ms, hold);
  const shownScore = !overlayScore ? undefined : guardScore ? guardedScore : score;
  // "live" follows the stream, not the overlay: a signed stream that is still
  // connecting hides the overlay but must keep the page's panels guarded.
  const videoLive = view.kind === 'live' || view.kind === 'reconnecting';
  useEffect(() => { onSync?.({ delayMs: delay.ms, hold, live: videoLive }); }, [delay.ms, hold, onSync, videoLive]);
  const retry = () => {
    setPlayerError(false);
    setAttempt(value => value + 1);
    if (signedRequired) signed.retry();
    onRetry();
  };

  return <View style={styles.frame}>
    <View style={[styles.video, { aspectRatio: shape.aspectRatio, maxWidth: shape.fullscreenOrientation === 'portrait' ? 420 : 720 }]} accessibilityLabel={view.kind === 'replay' ? 'Match replay video' : 'Live match video'}>
      {view.source ? <VideoSurface key={sourceKey} source={view.source} live={view.kind !== 'replay'}
        onError={signedRequired ? onSignedPlayerError : () => setPlayerError(true)} onPlayingChange={setPlaying} onLatency={onLatency} onShape={setShape} fullscreenOrientation={shape.fullscreenOrientation} /> : null}
      {view.showScoreBug && shownScore ? isRacquetScore(shownScore)
        ? <View pointerEvents="none" style={styles.racquetBug}><RacquetScoreBug score={shownScore} /></View>
        : <StreamScoreBug snapshot={shownScore} /> : null}
      {view.title && !(view.kind === 'reconnecting' && playing) ? <View style={[styles.message, view.source ? styles.messageOverVideo : null]} accessibilityLiveRegion="polite">
        {view.kind === 'reconnecting' ? <ActivityIndicator color={colors.accent} /> : null}
        <Text variant="h3" style={styles.messageTitle} accessibilityRole="header">{view.title}</Text>
        {view.detail ? <Text variant="caption" tone="muted" style={styles.messageDetail}>{view.detail}</Text> : null}
        {view.retry ? <Button title="Retry" size="sm" variant="secondary" accessibilityLabel="Retry live video" onPress={retry} style={{ marginTop: 10 }} /> : null}
      </View> : null}
    </View>
    <View style={styles.caption}>
      {view.kind === 'live' || view.kind === 'reconnecting' ? <LivePill label="LIVE VIDEO" /> : <Text style={styles.captionBadge}>{view.badge}</Text>}
      <Text style={styles.captionText} numberOfLines={1}>
        {view.kind === 'live' ? panelsSynced ? `Score synced to video (~${Math.round(delay.ms / 1000)} s behind)` : `Overlay synced to video (~${Math.round(delay.ms / 1000)} s behind) · panels below are live data`
          : view.kind === 'replay' ? 'Recording of this match'
            : panelsSynced ? 'Live score' : 'Panels below are live data'}
      </Text>
      {canReport ? <Pressable accessibilityRole="button" accessibilityLabel="Report this stream" onPress={() => setReportOpen(true)} hitSlop={8} style={({ pressed }) => [styles.close, pressed && { opacity: 0.7 }]}>
        <Text style={styles.closeText}>Report</Text>
      </Pressable> : null}
      {onClose ? <Pressable accessibilityRole="button" accessibilityLabel="Close video and stop watching" onPress={onClose} hitSlop={8} style={({ pressed }) => [styles.close, pressed && { opacity: 0.7 }]}>
        <Text style={styles.closeText}>✕ Close video</Text>
      </Pressable> : null}
    </View>
    {canReport ? <StreamReportSheet streamId={stream.id} sport={stream.sport} visible={reportOpen} onClose={() => setReportOpen(false)} /> : null}
  </View>;
}

function openExternal(url: string) {
  void Linking.openURL(url).catch(() => undefined);
}

/**
 * YouTube delivery: the embedded YouTube player when allowed, else a "Watch on
 * YouTube" card. Our score bar sits below the player, never over it (YouTube
 * policy), and is held back by YouTube's typical delay for the latency mode
 * (we cannot measure inside YouTube's player). Burned-in score: no bar of our
 * own, but `onSync` still reports the delay so the page's panels stay held.
 */
function YouTubeStreamPlayer({ stream, score, onRetry, onClose, guardScore = true, panelsSynced = false, onSync }: StreamPlayerProps) {
  const [playerError, setPlayerError] = useState<YouTubePlayerErrorKind>();
  const [attempt, setAttempt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const auth = useAuth();
  const [reportOpen, setReportOpen] = useState(false);
  const canReport = canReportStream({ liveVideoEnabled: isLiveVideoEnabled(), signedIn: Boolean(auth.session) });
  const view = youtubeViewState(stream, { playerError });
  const delayMs = youtubeSpoilerDelayMs(stream.youtube?.latency);
  const hold = youtubeHold(view, playing);
  const guardedScore = useSpoilerGuardedSnapshot<StreamOverlayScore>(view.showScoreBar && guardScore ? score : undefined, delayMs, hold);
  const shownScore = guardScore ? guardedScore : view.showScoreBar ? score : undefined;
  const videoLive = view.phase === 'live';
  useEffect(() => { onSync?.({ delayMs, hold, live: videoLive }); }, [delayMs, hold, onSync, videoLive]);

  const onPlayerEvent = useCallback((event: YouTubePlayerEvent) => {
    switch (event.type) {
      case 'ready': return;
      case 'playing': setPlaying(true); setAutoplayBlocked(false); return;
      case 'autoplayBlocked': setPlaying(false); setAutoplayBlocked(true); return;
      case 'error': setPlaying(false); setPlayerError(event.error); return;
      default: setPlaying(false);
    }
  }, []);
  const retry = () => {
    setPlayerError(undefined);
    setPlaying(false);
    setAttempt(value => value + 1);
    onRetry();
  };
  const seconds = Math.round(delayMs / 1000);
  const reconnecting = stream.status === 'RECONNECTING';
  const caption = view.phase === 'recording' ? 'Recording of this match on YouTube'
    : !videoLive ? panelsSynced ? 'Live score' : 'Panels below are live data'
      : [
        reconnecting ? 'Camera reconnecting' : undefined,
        autoplayBlocked && view.kind === 'embed' ? 'Tap play to start' : undefined,
        stream.burnedInScore
          ? panelsSynced ? `Score is in the video · panels held ~${seconds} s to match` : 'Score is in the video · panels below are live data'
          : panelsSynced ? `Score synced to video (~${seconds} s behind)` : `Score bar synced to video (~${seconds} s behind) · panels below are live data`,
      ].filter(Boolean).join(' · ');
  const channel = stream.youtube?.channelTitle;

  return <View style={styles.frame}>
    <View style={[styles.video, styles.youtubeVideo]} accessibilityLabel={view.phase === 'recording' ? 'Match recording on YouTube' : 'Live match video on YouTube'}>
      {view.kind === 'embed' && view.videoId
        ? <YouTubePlayer key={`${view.videoId}#${attempt}`} videoId={view.videoId} onEvent={onPlayerEvent}
          accessibilityLabel={view.phase === 'recording' ? 'YouTube player, match recording' : 'YouTube player, live match video'} />
        : <View style={styles.message} accessibilityLiveRegion="polite">
          <Text variant="h3" style={styles.messageTitle} accessibilityRole="header">{view.title}</Text>
          {view.detail ? <Text variant="caption" tone="muted" style={styles.messageDetail}>{view.detail}</Text> : null}
          {view.kind === 'linkOut' && channel ? <Text variant="caption" tone="muted" style={styles.messageDetail}>On {channel}</Text> : null}
          {view.kind === 'linkOut' && view.watchUrl ? <View style={styles.linkOutActions}>
            <Button title="Watch on YouTube" size="sm" accessibilityLabel="Watch this match on YouTube" onPress={() => openExternal(view.watchUrl!)} />
            {view.retry ? <Button title="Retry" size="sm" variant="secondary" accessibilityLabel="Retry the video here" onPress={retry} /> : null}
          </View> : null}
        </View>}
    </View>
    {view.showScoreBar && shownScore ? isRacquetScore(shownScore)
      ? <View style={styles.racquetBelow}><RacquetScoreBug score={shownScore} /></View>
      : <StreamScoreBug snapshot={shownScore} placement="below" /> : null}
    <View style={styles.caption}>
      {videoLive ? <LivePill label="LIVE VIDEO" /> : <Text style={styles.captionBadge}>{view.badge}</Text>}
      <Text style={styles.captionText} numberOfLines={2}>{caption}</Text>
      {canReport ? <Pressable accessibilityRole="button" accessibilityLabel="Report this stream" onPress={() => setReportOpen(true)} hitSlop={8} style={({ pressed }) => [styles.close, pressed && { opacity: 0.7 }]}>
        <Text style={styles.closeText}>Report</Text>
      </Pressable> : null}
      {onClose ? <Pressable accessibilityRole="button" accessibilityLabel="Close video and stop watching" onPress={onClose} hitSlop={8} style={({ pressed }) => [styles.close, pressed && { opacity: 0.7 }]}>
        <Text style={styles.closeText}>✕ Close video</Text>
      </Pressable> : null}
    </View>
    <View style={styles.attribution}>
      <Text style={styles.attributionText}>
        Video by YouTube. Watching means you agree to the{' '}
        <Text style={styles.attributionLink} accessibilityRole="link" onPress={() => openExternal(YOUTUBE_TERMS_URL)}>YouTube Terms of Service</Text>
        {' · '}
        <Text style={styles.attributionLink} accessibilityRole="link" onPress={() => openExternal(GOOGLE_PRIVACY_URL)}>Google Privacy Policy</Text>
      </Text>
    </View>
    {canReport ? <StreamReportSheet streamId={stream.id} sport={stream.sport} visible={reportOpen} onClose={() => setReportOpen(false)} /> : null}
  </View>;
}

function VideoSurface({ source, live, onError, onPlayingChange, onLatency, onShape, fullscreenOrientation }: {
  source: string; live: boolean; onError: () => void; onPlayingChange: (playing: boolean) => void; onLatency: (sample: LatencySample) => void;
  onShape: (shape: VideoFrameShape) => void; fullscreenOrientation: VideoFrameShape['fullscreenOrientation'];
}) {
  const player = useVideoPlayer({ uri: source, contentType: 'hls' }, created => {
    created.muted = false;
    created.timeUpdateEventInterval = 1;
    created.play();
  });
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  const { isPlaying } = useEvent(player, 'playingChange', { isPlaying: player.playing });
  useEffect(() => { if (status === 'error') onError(); }, [onError, status]);
  useEffect(() => { onPlayingChange(isPlaying); }, [isPlaying, onPlayingChange]);
  useEffect(() => () => onPlayingChange(false), [onPlayingChange]);
  // Native players report the picture size; web doesn't, so it keeps the 16:9 frame.
  useEventListener(player, 'videoTrackChange', ({ videoTrack }) => {
    const next = videoFrameShape(videoTrack?.size);
    onShape(next);
  });
  useEventListener(player, 'timeUpdate', payload => {
    if (live) onLatency({ offsetFromLiveSeconds: payload.currentOffsetFromLive, liveTimestampMs: payload.currentLiveTimestamp, now: Date.now() });
  });
  return <>
    <VideoView player={player} style={StyleSheet.absoluteFill} contentFit="contain" nativeControls
      fullscreenOptions={{ enable: true, orientation: fullscreenOrientation }} allowsPictureInPicture />
    {status === 'loading' ? <View pointerEvents="none" style={styles.spinner}><ActivityIndicator color={colors.accent} accessibilityLabel="Loading video" /></View> : null}
  </>;
}

const styles = StyleSheet.create({
  frame: { backgroundColor: '#000000', borderBottomWidth: 1, borderColor: colors.border },
  video: { width: '100%', alignSelf: 'center', backgroundColor: '#000000', overflow: 'hidden' },
  message: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24, gap: 4, backgroundColor: '#07100b' },
  messageOverVideo: { backgroundColor: 'rgba(7, 16, 11, 0.6)' },
  messageTitle: { textAlign: 'center' },
  messageDetail: { textAlign: 'center' },
  spinner: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
  racquetBug: { position: 'absolute', left: 8, bottom: 8, maxWidth: '64%' },
  // YouTube: 16:9, never below YouTube's 200x200 minimum, nothing layered on top.
  youtubeVideo: { aspectRatio: 16 / 9, maxWidth: 720, minHeight: YOUTUBE_PLAYER_MIN_SIZE, minWidth: YOUTUBE_PLAYER_MIN_SIZE },
  racquetBelow: { paddingHorizontal: 8, paddingVertical: 6, backgroundColor: '#07100b', alignItems: 'flex-start' },
  linkOutActions: { flexDirection: 'row', gap: 8, marginTop: 10 },
  attribution: { paddingHorizontal: 18, paddingBottom: 7, backgroundColor: colors.bg },
  attributionText: { fontFamily: fonts.mono, fontSize: 9, lineHeight: 13, letterSpacing: 0.3, color: colors.textDim },
  attributionLink: { fontFamily: fonts.mono, fontSize: 9, color: colors.accent, textDecorationLine: 'underline' },
  caption: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 18, paddingVertical: 7, backgroundColor: colors.bg },
  captionBadge: { fontFamily: fonts.mono, fontSize: 9, letterSpacing: 1.4, color: colors.textMuted, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999, borderWidth: 1, borderColor: colors.border },
  close: { minHeight: 32, justifyContent: 'center', paddingHorizontal: 10, borderRadius: 999, borderWidth: 1, borderColor: colors.border },
  closeText: { fontFamily: fonts.mono, fontSize: 10, letterSpacing: 0.6, color: colors.text },
  captionText: { flex: 1, fontFamily: fonts.mono, fontSize: 9, letterSpacing: 0.4, color: colors.textDim },
});
