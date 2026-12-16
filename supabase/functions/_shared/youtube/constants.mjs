// YouTube Live constants (docs/streaming/youtube-streaming-requirements.md,
// docs/streaming/youtube-research-platform.md). Mirrors lib/streaming/contract.ts
// where the contract defines a value; youtube.test.ts keeps them in step.

export const STREAM_PROVIDERS = Object.freeze(['CLOUDFLARE', 'YOUTUBE']);
export const YOUTUBE_CHANNEL_KINDS = Object.freeze(['ORGANISER', 'SPORTSTAGE']);
export const YOUTUBE_LATENCIES = Object.freeze(['normal', 'low', 'ultraLow']);
export const DEFAULT_YOUTUBE_LATENCY = 'low';

/** youtube.force-ssl is required for liveBroadcasts/liveStreams. Nothing else is requested (data minimisation). */
export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
export const YOUTUBE_OAUTH_SCOPES = Object.freeze([YOUTUBE_SCOPE]);

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';

/** At most this many active (CREATED/LIVE/RECONNECTING) streams on the SportStage channel. YouTube allows 10. */
export const YOUTUBE_FALLBACK_MAX_CONCURRENT = 8;
export const YOUTUBE_FALLBACK_CHANNEL_TITLE = 'SportStage';

/** youtube-connect refresh: readiness checks at least this far apart (also enforced in SQL), and per UTC day. */
export const READINESS_CHECK_MIN_SECONDS = 60;
export const READINESS_CHECKS_PER_DAY = 20;

/** OAuth state lifetime (the database caps it at 10 minutes as well). */
export const OAUTH_STATE_TTL_SECONDS = 600;
/** Refresh a cached access token this long before Google's expiry. */
export const ACCESS_TOKEN_MARGIN_SECONDS = 60;
/** liveBroadcasts.list accepts up to 50 ids per call. */
export const YOUTUBE_LIST_BATCH = 50;

/** snippet.title: 1 to 100 characters, no angle brackets. */
export const YOUTUBE_TITLE_MAX = 100;
export const YOUTUBE_DESCRIPTION_MAX = 5000;
export const SPORTSTAGE_WEB_URL = 'https://sportstageapp.com';

/** Where youtube-oauth-callback sends the user: the app deep link, or the web account page. */
export const APP_RETURN_URL = 'sportstage://youtube-connected';
export const DEFAULT_WEB_RETURN_URL = 'https://sportstageapp.expo.app/account';

/**
 * Readiness check and stream-create error reasons (developers.google.com/youtube/v3/live/docs/errors).
 * BLOCKED: YouTube restricted the channel: never fall back (circumvention).
 */
export const YOUTUBE_BLOCKED_REASONS = Object.freeze(['livePermissionBlocked', 'insufficientLivePermissions']);
export const YOUTUBE_NOT_LIVE_REASONS = Object.freeze(['liveStreamingNotEnabled']);
export const YOUTUBE_NO_EMBED_REASONS = Object.freeze(['invalidEmbedSetting']);
/** Google refused the refresh token (revoked, expired, 6 months unused): the organiser must reconnect. */
export const YOUTUBE_RECONNECT_REASON = 'invalid_grant';
/** transition(complete) on a broadcast that is already complete. */
export const YOUTUBE_ALREADY_COMPLETE_REASONS = Object.freeze(['redundantTransition']);

/** Quota cost per call kind (developers.google.com/youtube/v3/determine_quota_cost, 2026-12). */
export const YOUTUBE_QUOTA_UNITS = Object.freeze({
  'channels.list': 1,
  'liveBroadcasts.insert': 1,
  'liveBroadcasts.bind': 1,
  'liveBroadcasts.transition': 1,
  'liveBroadcasts.delete': 1,
  'liveBroadcasts.list': 1,
  'liveStreams.insert': 1,
  'liveStreams.delete': 1,
  'liveStreams.list': 1,
});
