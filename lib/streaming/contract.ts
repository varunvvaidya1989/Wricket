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
export type StreamSport = 'CRICKET';

/** One row of public.match_streams as the client sees it (no secrets). */
export interface MatchStream {
  id: string;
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
}

/** Edge Function names. All require a signed-in user. */
export const STREAM_FUNCTIONS = {
  create: 'stream-create',
  credentials: 'stream-credentials',
  end: 'stream-end',
  webhook: 'stream-webhook',
} as const;

/** stream-create: the match's scorer or tournament organiser creates (idempotent per match). */
export interface CreateStreamRequest { matchId: string; visibility: StreamVisibility }
export interface CreateStreamResponse { stream: MatchStream }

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
export interface StreamFunctionError { error: string; code: StreamErrorCode }
export type StreamErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'ALREADY_ENDED'
  | 'PROVIDER_UNAVAILABLE'
  | 'MINUTES_BUDGET_EXCEEDED';

/**
 * Publisher quality profiles (plan §4). 4-second keyframes: Cloudflare ends ingest
 * (ERR_GOP_OUT_OF_RANGE) outside 2-8 s and recommends 4 s; exactly 2 s let encoder
 * jitter fall below the limit. YouTube accepts up to 4 s.
 */
export type QualityProfileId = 'STANDARD' | 'DATA_SAVER' | 'EMERGENCY';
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
  STANDARD: { id: 'STANDARD', label: 'Standard 720p', width: 1280, height: 720, fps: 30, videoBitrate: 2_500_000, minVideoBitrate: 1_500_000, maxVideoBitrate: 3_500_000, audioBitrate: 128_000, keyframeIntervalSeconds: 4 },
  DATA_SAVER: { id: 'DATA_SAVER', label: 'Data saver 480p', width: 854, height: 480, fps: 30, videoBitrate: 1_200_000, minVideoBitrate: 700_000, maxVideoBitrate: 1_600_000, audioBitrate: 96_000, keyframeIntervalSeconds: 4 },
  EMERGENCY: { id: 'EMERGENCY', label: 'Emergency 360p', width: 640, height: 360, fps: 25, videoBitrate: 600_000, minVideoBitrate: 400_000, maxVideoBitrate: 800_000, audioBitrate: 64_000, keyframeIntervalSeconds: 4 },
};

/** Safety limits (plan §7). */
export const STREAM_LIMITS = {
  maxDurationMinutes: 360,
  reconnectGraceSeconds: 60,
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
