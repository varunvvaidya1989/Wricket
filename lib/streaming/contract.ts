/**
 * Live video streaming: the shared contract between the backend (Supabase
 * migration + Edge Functions), the viewer (player + score overlay) and the
 * publisher (streaming phone). See docs/lightweight-live-streaming-plan.md.
 *
 * Every part of the feature imports its shapes from here. Change this file
 * only through the streaming lead, never inside one area alone.
 */

export type StreamStatus = 'CREATED' | 'LIVE' | 'RECONNECTING' | 'ENDED' | 'FAILED';
export type StreamVisibility = 'PUBLIC' | 'TOURNAMENT' | 'FOLLOWERS';
/**
 * Sports a stream can belong to. CRICKET streams link to public.matches; the
 * racquet sports link to public.sport_scoring_matches
 * (docs/streaming/badminton-streaming-requirements.md).
 */
export type StreamSport = 'CRICKET' | 'BADMINTON' | 'TENNIS' | 'PADEL' | 'TABLE_TENNIS' | 'PICKLEBALL';

/**
 * Sports that may go live today. The database accepts every StreamSport;
 * stream-create refuses the others. Add a sport here (and in the functions'
 * constants.mjs) to launch it.
 */
export const STREAMING_SPORTS: readonly StreamSport[] = ['CRICKET', 'BADMINTON'];

export function isStreamingSport(sport: StreamSport): boolean {
  return STREAMING_SPORTS.includes(sport);
}

/** The app's sport id (lib/sports, e.g. 'badminton', 'table-tennis') as a StreamSport. */
export function streamSportFromSportId(sportId: string): StreamSport | undefined {
  const value = sportId.trim().toUpperCase().replace(/-/g, '_');
  return (['CRICKET', 'BADMINTON', 'TENNIS', 'PADEL', 'TABLE_TENNIS', 'PICKLEBALL'] as const)
    .find(sport => sport === value);
}

/** One row of public.match_streams as the client sees it (no secrets). */
export interface MatchStream {
  id: string;
  /**
   * The match in its own sport: public.matches.id for CRICKET,
   * public.sport_scoring_matches.id for the racquet sports.
   */
  matchId: string;
  sport: StreamSport;
  status: StreamStatus;
  visibility: StreamVisibility;
  /** HLS manifest URL. Undefined until the provider has created the input. */
  playbackUrl?: string;
  /** Recording playback URL once the provider has finished processing. */
  replayUrl?: string;
  startedAt?: string;
  endedAt?: string;
  createdAt: string;
  /** Why the stream ended, once ENDED or FAILED. */
  endReason?: StreamEndReason;
  /** Where the video is delivered. Undefined on older rows means CLOUDFLARE. */
  provider?: StreamProvider;
  /** YouTube streams: the video id to embed, and whose channel carries it. */
  youtube?: YouTubeStreamInfo;
  /** The score is drawn into the video frames (phase 2): players hide their own score bar. */
  burnedInScore?: boolean;
}

/**
 * CLOUDFLARE: Cloudflare Stream (all audiences; signed playback for non-public).
 * YOUTUBE: the phone streams RTMPS straight to YouTube; PUBLIC streams only.
 * See docs/streaming/youtube-streaming-requirements.md.
 */
export type StreamProvider = 'CLOUDFLARE' | 'YOUTUBE';

/** ORGANISER: the match owner's connected channel. SPORTSTAGE: the platform fallback channel. */
export type YouTubeChannelKind = 'ORGANISER' | 'SPORTSTAGE';

export interface YouTubeStreamInfo {
  videoId: string;
  channelKind: YouTubeChannelKind;
  channelTitle?: string;
  /** False when the player must link out ("Watch on YouTube") instead of embedding. */
  embeddable: boolean;
  /** Watch URL on youtube.com. */
  watchUrl: string;
  latency: YouTubeLatency;
}

export type YouTubeLatency = 'normal' | 'low' | 'ultraLow';

/**
 * Typical viewer delay per YouTube latency mode, for the spoiler guard when the
 * score is not burned into the video (we cannot measure inside YouTube's player).
 */
export const YOUTUBE_SPOILER_DELAY_MS: Record<YouTubeLatency, number> = {
  normal: 25_000,
  low: 10_000,
  ultraLow: 5_000,
};

/** youtube-connect request. `returnTo` picks the deep link (native) or /account (web) after Google. */
export interface YouTubeConnectRequest {
  /**
   * `complete`: the signed-in user claims the connection the OAuth callback
   * saved as pending, with the one-time `nonce` from the return link. A
   * connection is never used until the same account completes it (stops a
   * consent link started by someone else attaching your channel to them).
   */
  action: 'start' | 'status' | 'refresh' | 'disconnect' | 'complete';
  returnTo?: 'native' | 'web';
  nonce?: string;
}

/** youtube-connect `start`: the Google consent URL (always https://accounts.google.com). */
export interface YouTubeConnectStartResponse { url: string; expiresAt: string }

/**
 * Status the OAuth callback sends back: `sportstage://youtube-connected?status=…&nonce=…`
 * (native) or `/account?youtube=…&nonce=…` (web). With a nonce the app must call
 * `complete` before the connection takes effect.
 */
export type YouTubeConnectResult =
  | 'connected' | 'embed_not_ready' | 'not_live_enabled' | 'blocked' | 'check_failed'
  | 'cancelled' | 'missing_scope' | 'no_channel' | 'error';

/** The signed-in user's YouTube connection, as the app sees it (never tokens). */
export interface YouTubeConnection {
  status: 'NOT_CONNECTED' | 'CONNECTED' | 'NEEDS_RECONNECT';
  channelId?: string;
  channelTitle?: string;
  /** Result of the live readiness check at connect/refresh time. */
  liveReady?: boolean;
  embedReady?: boolean;
  /** Live streaming blocked by YouTube: never fall back to the SportStage channel. */
  liveBlocked?: boolean;
  connectedAt?: string;
  /**
   * Server switch: YouTube delivery is offered at all (Google credentials set,
   * feature on). False or missing → the app does not offer "Stream to YouTube".
   */
  serviceAvailable?: boolean;
  /** The SportStage fallback channel can take a stream now (enabled and under its cap). */
  fallbackAvailable?: boolean;
}

/**
 * USER: the streamer or organiser (stream-end). ADMIN: platform kill switch.
 * ALLOWANCE: monthly minutes used up (sweep). EXPIRED: abandoned, never
 * connected, or past the maximum duration (sweep). PROVIDER: creation failed.
 */
export type StreamEndReason = 'USER' | 'ADMIN' | 'ALLOWANCE' | 'EXPIRED' | 'PROVIDER';

/**
 * Non-public streams need a signed, short-lived playback URL (scaling stage 1):
 * their stored URLs do not play on their own. Ask stream-playback for one.
 * Public streams keep plain URLs so the CDN can cache them for every viewer.
 */
export function requiresSignedPlayback(visibility: StreamVisibility): boolean {
  return visibility !== 'PUBLIC';
}

/** Edge Function names. All require a signed-in user (except the OAuth callback). */
export const STREAM_FUNCTIONS = {
  /** YouTube: start OAuth (returns the Google consent URL), get status, disconnect. */
  youtubeConnect: 'youtube-connect',
  /** YouTube: OAuth redirect target (code exchange, token storage, readiness check). */
  youtubeCallback: 'youtube-oauth-callback',
  create: 'stream-create',
  credentials: 'stream-credentials',
  end: 'stream-end',
  webhook: 'stream-webhook',
  /** Signed playback URL for a non-public stream the caller may watch. */
  playback: 'stream-playback',
  /** Platform admin ends any stream (moderation kill switch). */
  adminEnd: 'stream-admin-end',
} as const;

/** stream-create: the match's scorer or tournament organiser creates (idempotent per match). */
export interface CreateStreamRequest {
  matchId: string;
  visibility: StreamVisibility;
  /** Defaults to CRICKET, so older apps keep working. */
  sport?: StreamSport;
  /**
   * Ask for YouTube delivery (PUBLIC only). The server decides the channel
   * (organiser's, else the SportStage fallback) and may refuse. Omitted =
   * CLOUDFLARE, so older apps keep working.
   */
  provider?: StreamProvider;
  /** YouTube: the organiser's made-for-kids declaration (COPPA). Required when provider is YOUTUBE. */
  madeForKids?: boolean;
  /** YouTube: requested latency; default 'low'. */
  latency?: YouTubeLatency;
  /** The phone will draw the score into the video (phase 2). */
  burnedInScore?: boolean;
}

/**
 * Visibilities a sport offers. Racquet-sport streams have no FOLLOWERS option
 * (following a sport match is self-service, so it is no audience), and a
 * friendly (no competition) can only be streamed to its players: TOURNAMENT
 * means "the match's participants" there. PUBLIC racquet streams are open to
 * guests when the competition is PUBLIC.
 */
export function streamVisibilitiesFor(sport: StreamSport, options: { friendly: boolean }): readonly StreamVisibility[] {
  if (sport === 'CRICKET') return ['PUBLIC', 'TOURNAMENT', 'FOLLOWERS'];
  return options.friendly ? ['TOURNAMENT'] : ['PUBLIC', 'TOURNAMENT'];
}
export interface CreateStreamResponse { stream: MatchStream; usage: StreamUsage }

/**
 * Streaming minutes allowance of the account that pays for the stream: the
 * tournament's owner, or the match creator for a friendly. Calendar month, UTC.
 */
export interface StreamUsage {
  allowanceMinutes: number;
  usedMinutes: number;
  remainingMinutes: number;
  /** ISO time the allowance resets. */
  periodEndsAt: string;
}

/** stream-playback: signed URL for a stream the caller may watch (RLS audience). */
export interface StreamPlaybackRequest { streamId: string; kind: 'live' | 'replay' }
export interface StreamPlaybackResponse { url: string; expiresAt: string }

/** stream-admin-end: platform admins only. */
export interface AdminEndStreamRequest { streamId: string; reason: string }
export interface AdminEndStreamResponse { stream: MatchStream }

/** Viewer reports: inserted straight into public.stream_reports under RLS. */
/** NOT_CRICKET stays valid for existing reports; racquet-sport streams use NOT_THIS_MATCH. */
export type StreamReportReason = 'INAPPROPRIATE' | 'NOT_CRICKET' | 'NOT_THIS_MATCH' | 'PRIVACY' | 'COPYRIGHT' | 'OTHER';
export interface StreamReportInput { streamId: string; reason: StreamReportReason; details?: string }

/**
 * stream-credentials: one-time RTMPS ingest details for the streaming phone.
 * Keep in memory only. Never log, persist or send these anywhere else.
 */
export interface StreamCredentialsRequest { streamId: string }
export interface StreamCredentialsResponse { rtmpsUrl: string; streamKey: string; expiresAt: string }

/** stream-end: scorer or organiser ends the stream. Idempotent. */
export interface EndStreamRequest { streamId: string }
export interface EndStreamResponse { stream: MatchStream }

/** Error body returned by every stream function with a non-2xx status. */
export interface StreamFunctionError {
  error: string;
  code: StreamErrorCode;
  /** Present with MINUTES_BUDGET_EXCEEDED, so the app can say when minutes reset. */
  usage?: StreamUsage;
}
export type StreamErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'ALREADY_ENDED'
  | 'PROVIDER_UNAVAILABLE'
  | 'MINUTES_BUDGET_EXCEEDED'
  | 'RATE_LIMITED'
  /** stream-create: this sport cannot go live yet (see STREAMING_SPORTS). */
  | 'SPORT_NOT_AVAILABLE'
  /** YouTube delivery refused: blocked channel, no channel and fallback unavailable/full, or not PUBLIC. */
  | 'YOUTUBE_UNAVAILABLE';

/**
 * Publisher quality profiles (plan §4). 4-second keyframes: Cloudflare ends ingest
 * (ERR_GOP_OUT_OF_RANGE) outside 2-8 s and recommends 4 s; exactly 2 s let encoder
 * jitter fall below the limit. YouTube accepts up to 4 s.
 */
export type QualityProfileId = 'SMOOTH_60' | 'STANDARD' | 'DATA_SAVER' | 'EMERGENCY';
export interface QualityProfile {
  id: QualityProfileId;
  label: string;
  width: number;
  height: number;
  fps: number;
  videoBitrate: number;
  minVideoBitrate: number;
  maxVideoBitrate: number;
  audioBitrate: number;
  keyframeIntervalSeconds: number;
}

export const QUALITY_PROFILES: Record<QualityProfileId, QualityProfile> = {
  /** Opt-in, Wi-Fi only, for fast racquet play (shuttle speed). Never chosen automatically. */
  SMOOTH_60: { id: 'SMOOTH_60', label: 'Smooth 720p 60 fps', width: 1280, height: 720, fps: 60, videoBitrate: 4_000_000, minVideoBitrate: 2_500_000, maxVideoBitrate: 5_000_000, audioBitrate: 128_000, keyframeIntervalSeconds: 4 },
  STANDARD: { id: 'STANDARD', label: 'Standard 720p', width: 1280, height: 720, fps: 30, videoBitrate: 2_500_000, minVideoBitrate: 1_500_000, maxVideoBitrate: 3_500_000, audioBitrate: 128_000, keyframeIntervalSeconds: 4 },
  DATA_SAVER: { id: 'DATA_SAVER', label: 'Data saver 480p', width: 854, height: 480, fps: 30, videoBitrate: 1_200_000, minVideoBitrate: 700_000, maxVideoBitrate: 1_600_000, audioBitrate: 96_000, keyframeIntervalSeconds: 4 },
  EMERGENCY: { id: 'EMERGENCY', label: 'Emergency 360p', width: 640, height: 360, fps: 25, videoBitrate: 600_000, minVideoBitrate: 400_000, maxVideoBitrate: 800_000, audioBitrate: 64_000, keyframeIntervalSeconds: 4 },
};

/** Quality profiles a sport may use. SMOOTH_60 is an opt-in for racquet sports. */
export function qualityProfilesFor(sport: StreamSport): readonly QualityProfileId[] {
  return sport === 'CRICKET'
    ? ['STANDARD', 'DATA_SAVER', 'EMERGENCY']
    : ['SMOOTH_60', 'STANDARD', 'DATA_SAVER', 'EMERGENCY'];
}

/**
 * Score shown over a racquet-sport stream (score bar on the streaming phone
 * and in the player). Built from the sport scoring feed for signed-in viewers
 * (detail FULL) or from the guest-safe public snapshot (detail HEADLINE: no
 * serve marker or completed games).
 */
export interface RacquetScoreSide {
  name: string;
  /** Games (badminton, table tennis, pickleball) or sets (tennis, padel) won. */
  unitsWon: number;
  /** Points in the current game, in the sport's notation ("15", "AD", "11"). */
  currentScore: string;
  serving: boolean;
}

export interface RacquetScoreSnapshot {
  kind: 'RACQUET';
  /** Changes whenever anything shown changes; the spoiler guard dedupes on it. */
  key: string;
  sport: StreamSport;
  detail: 'FULL' | 'HEADLINE';
  status: 'SCHEDULED' | 'LIVE' | 'COMPLETED' | 'ABANDONED';
  sides: readonly [RacquetScoreSide, RacquetScoreSide];
  /** Completed games or sets, oldest first: [side A, side B] points. Empty for HEADLINE. */
  rounds: readonly (readonly [number, number])[];
  /** e.g. "GAME 3", "TIE-BREAK". */
  currentUnitLabel?: string;
  /** e.g. "MATCH POINT", "GAME POINT". */
  context?: string;
  winnerName?: string;
}

/**
 * Score drawn into the video (phase 2) is public and permanent on YouTube:
 * team/side names only, never player names (product decision 2026-12-15).
 */
export const BURNED_IN_SCORE_NAMES = 'TEAMS_ONLY' as const;

/** Safety limits (plan §7). */
export const STREAM_LIMITS = {
  maxDurationMinutes: 360,
  reconnectGraceSeconds: 60,
  /** stream-create calls per user per rolling hour. */
  createsPerUserPerHour: 10,
  /** Default monthly allowance per paying account until plans exist (product to confirm). */
  defaultMonthlyMinutes: 600,
  /** Minutes a live stream may run past the allowance before the sweep ends it. */
  budgetGraceMinutes: 5,
  /** The streaming phone warns when this many minutes remain. */
  lowBalanceWarningMinutes: 15,
  /** Lifetime of a signed playback URL; the player asks again before it expires. */
  playbackTokenMinutes: 240,
} as const;

/**
 * Release switch. Off unless the build sets EXPO_PUBLIC_ENABLE_LIVE_VIDEO=true.
 * Every streaming entry point (Go live, player, badges) must check this.
 * The default must spell out `process.env.EXPO_PUBLIC_…` literally: Expo only
 * inlines literal references into app bundles.
 */
export function isLiveVideoEnabled(
  env: Record<string, string | undefined> = { EXPO_PUBLIC_ENABLE_LIVE_VIDEO: process.env.EXPO_PUBLIC_ENABLE_LIVE_VIDEO },
): boolean {
  return env.EXPO_PUBLIC_ENABLE_LIVE_VIDEO === 'true';
}
