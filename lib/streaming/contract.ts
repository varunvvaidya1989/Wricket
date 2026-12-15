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
  /** Why the stream ended, once ENDED or FAILED. */
  endReason?: StreamEndReason;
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

/** Edge Function names. All require a signed-in user. */
export const STREAM_FUNCTIONS = {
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
export interface CreateStreamRequest { matchId: string; visibility: StreamVisibility }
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
export type StreamReportReason = 'INAPPROPRIATE' | 'NOT_CRICKET' | 'PRIVACY' | 'COPYRIGHT' | 'OTHER';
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
  | 'RATE_LIMITED';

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
