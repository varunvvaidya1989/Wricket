// Mirrors lib/streaming/contract.ts (Deno cannot import the app's TypeScript).
// supabase/functions/_shared/streaming/cloudflare.test.ts keeps the two in step.

export const STREAM_STATUSES = Object.freeze(['CREATED', 'LIVE', 'RECONNECTING', 'ENDED', 'FAILED']);
export const ACTIVE_STREAM_STATUSES = Object.freeze(['CREATED', 'LIVE', 'RECONNECTING']);
export const STREAM_VISIBILITIES = Object.freeze(['PUBLIC', 'TOURNAMENT', 'FOLLOWERS']);
export const STREAM_LIMITS = Object.freeze({ maxDurationMinutes: 360, reconnectGraceSeconds: 60 });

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
/** stream-sweep: rows handled per run (each may call Cloudflare). */
export const SWEEP_BATCH_SIZE = 25;
/** Minimum length of the scheduler's shared secret. */
export const MIN_SWEEP_SECRET_LENGTH = 32;

export const MAX_REQUEST_BYTES = 4096;
export const MAX_WEBHOOK_BYTES = 65536;

/** Server-side row columns. Never send provider_input_id or created_by to clients. */
export const STREAM_ROW_COLUMNS =
  'id, match_id, sport, status, visibility, playback_url, replay_url, recording_id, provider_input_id, created_by, started_at, ended_at, created_at, status_changed_at';
