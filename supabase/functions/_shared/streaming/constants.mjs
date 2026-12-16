// Mirrors lib/streaming/contract.ts (Deno cannot import the app's TypeScript).
// supabase/functions/_shared/streaming/cloudflare.test.ts keeps the two in step.

export const STREAM_STATUSES = Object.freeze(['CREATED', 'LIVE', 'RECONNECTING', 'ENDED', 'FAILED']);
export const ACTIVE_STREAM_STATUSES = Object.freeze(['CREATED', 'LIVE', 'RECONNECTING']);
export const STREAM_VISIBILITIES = Object.freeze(['PUBLIC', 'TOURNAMENT', 'FOLLOWERS']);
/** Contract StreamSport: every sport match_streams accepts. */
export const STREAM_SPORTS = Object.freeze(['CRICKET', 'BADMINTON', 'TENNIS', 'PADEL', 'TABLE_TENNIS', 'PICKLEBALL']);
/** Contract STREAMING_SPORTS: sports stream-create lets go live. Add a sport here to launch it. */
export const STREAMING_SPORTS = Object.freeze(['CRICKET', 'BADMINTON']);

/** CRICKET streams link to public.matches; the racquet sports to public.sport_scoring_matches. */
export function matchColumnFor(sport) {
  return sport === 'CRICKET' ? 'match_id' : 'sport_scoring_match_id';
}
export const STREAM_END_REASONS = Object.freeze(['USER', 'ADMIN', 'ALLOWANCE', 'EXPIRED', 'PROVIDER']);
export const STREAM_LIMITS = Object.freeze({
  maxDurationMinutes: 360,
  reconnectGraceSeconds: 60,
  createsPerUserPerHour: 10,
  defaultMonthlyMinutes: 600,
  budgetGraceMinutes: 5,
  lowBalanceWarningMinutes: 15,
  playbackTokenMinutes: 240,
});

/** Contract requiresSignedPlayback: non-public streams play only with a signed URL. */
export function requiresSignedPlayback(visibility) {
  return visibility !== 'PUBLIC';
}

/** Matches in these states cannot start a new stream. */
export const FINISHED_MATCH_STATUSES = Object.freeze(['COMPLETED', 'ABANDONED']);

/** Advisory lifetime returned with ingest credentials; the phone must fetch again after this. */
export const CREDENTIALS_TTL_SECONDS = 300;
/** Cloudflare Stream webhook signatures older or newer than this are rejected. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;
/** Cloudflare Notifications (live input events) carry an unsigned `ts`; reject older deliveries. */
export const NOTIFICATION_TOLERANCE_SECONDS = 900;
/** Plan §9: recordings kept for 30 days by default (Cloudflare minimum is 30). */
export const RECORDING_RETENTION_DAYS = 30;

/** stream-sweep: end RECONNECTING streams after the reconnect grace plus a 2 min margin. */
export const SWEEP_RECONNECTING_SECONDS = STREAM_LIMITS.reconnectGraceSeconds + 120;
/** stream-sweep: end CREATED streams that never connected after 15 min. */
export const SWEEP_CREATED_SECONDS = 15 * 60;
/** stream-sweep: rows handled per run, and how many are processed at once (each may call Cloudflare). */
export const SWEEP_BATCH_SIZE = 100;
export const SWEEP_CONCURRENCY = 5;
/** Minimum length of the scheduler's shared secret. */
export const MIN_SWEEP_SECRET_LENGTH = 32;

/** stream-admin-end: free-text reason, stored server-side only (match_streams.end_note). */
export const MAX_ADMIN_REASON_LENGTH = 500;

export const MAX_REQUEST_BYTES = 4096;
export const MAX_WEBHOOK_BYTES = 65536;

/** Server-side row columns. Never send provider_input_id, created_by or the other server-only columns to clients. */
export const STREAM_ROW_COLUMNS =
  'id, match_id, sport_scoring_match_id, sport, status, visibility, playback_url, replay_url, recording_id, provider_input_id, created_by, billing_owner_id, '
  + 'started_at, ended_at, created_at, status_changed_at, end_reason, end_note, ended_by, last_error_code, last_error_at, '
  // YouTube (20261217090000_youtube_streaming.sql). youtube_stream_id, youtube_connection_id and youtube_made_for_kids are server only.
  + 'provider, youtube_video_id, youtube_stream_id, youtube_channel_kind, youtube_channel_title, youtube_embeddable, youtube_latency, '
  + 'burned_in_score, youtube_connection_id, youtube_made_for_kids';
