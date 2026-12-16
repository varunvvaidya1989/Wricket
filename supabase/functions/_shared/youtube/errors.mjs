import { ProviderError } from '../streaming/cloudflare.mjs';

/** Google reasons (and our own) that may appear in messages and logs; anything else becomes 'other'. */
const KNOWN_REASONS = new Set([
  'liveStreamingNotEnabled', 'livePermissionBlocked', 'insufficientLivePermissions', 'invalidEmbedSetting', 'invalidLatencyPreferenceOptions',
  'userBroadcastsExceedLimit', 'userRequestsExceedRateLimit', 'invalidScheduledStartTime', 'errorStreamInactive', 'invalidTransition',
  'redundantTransition', 'liveBroadcastBindingNotAllowed', 'liveBroadcastNotFound', 'liveStreamNotFound', 'liveBroadcastDeletionNotAllowed',
  'concurrentBroadcastsExceedLimit', 'sharedIngestionBroadcastsExceedLimit', 'quotaExceeded', 'rateLimitExceeded', 'dailyLimitExceeded',
  'forbidden', 'insufficientPermissions', 'authError', 'backendError', 'notFound', 'invalid_grant', 'invalid_token', 'invalid_request',
  'invalid_client', 'unauthorized_client', 'access_denied',
  // Ours.
  'network', 'badResponse', 'fallbackUnavailable', 'connectionMissing', 'tokenUnreadable', 'unknown',
]);

export function sanitiseReason(reason) {
  return typeof reason === 'string' && KNOWN_REASONS.has(reason) ? reason : 'other';
}

/**
 * A failed Google/YouTube call. `reason` is Google's machine-readable reason
 * (errors[0].reason, or the OAuth `error` such as invalid_grant); the message
 * never contains response bodies, tokens or keys. Extends ProviderError so the
 * stream functions' shared wrapper answers PROVIDER_UNAVAILABLE (502) for
 * unexpected failures, exactly as for Cloudflare.
 */
export class YouTubeApiError extends ProviderError {
  constructor(status, reason = 'unknown', call = 'youtube') {
    super(status);
    this.name = 'YouTubeApiError';
    this.reason = sanitiseReason(reason);
    this.call = typeof call === 'string' && /^[A-Za-z.]{1,40}$/.test(call) ? call : 'youtube';
    this.message = `YouTube ${this.call} failed (${status} ${this.reason})`;
  }
}

/** True when `error` is a YouTubeApiError with one of the reasons. */
export function hasReason(error, reasons) {
  return error instanceof YouTubeApiError && (Array.isArray(reasons) ? reasons.includes(error.reason) : error.reason === reasons);
}
