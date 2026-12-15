import { PROVIDER_UID_PATTERN } from '../_shared/streaming/cloudflare.mjs';
import {
  ACTIVE_STREAM_STATUSES, MAX_WEBHOOK_BYTES, NOTIFICATION_TOLERANCE_SECONDS, WEBHOOK_TOLERANCE_SECONDS,
} from '../_shared/streaming/constants.mjs';
import { exceedsMaxDuration, fail, isActiveStatus, json, parseJsonObject, readBody } from '../_shared/streaming/http.mjs';
import { endStream } from '../_shared/streaming/lifecycle.mjs';
import { notificationSecretMatches, verifyStreamSignature } from '../_shared/streaming/webhookAuth.mjs';

/**
 * stream-webhook: Cloudflare -> match_streams status. No user auth.
 * - `Webhook-Signature` (Stream webhook, HMAC-SHA256): recording ready -> replay_url.
 * - `cf-webhook-auth` (Notifications, shared secret): live_input.connected /
 *   disconnected / errored -> LIVE / RECONNECTING / RECONNECTING. A publisher that
 *   keeps sending recovers on the next `connected`; stream-sweep ends it otherwise.
 * Unknown inputs and events are acknowledged (200) and ignored.
 */
export function createStreamWebhookHandler({
  store, cloudflare, streamWebhookSecret, notificationWebhookSecret, now = () => new Date(), log,
}) {
  return async request => {
    if (request.method !== 'POST') return fail('INVALID_REQUEST', 'POST required.', 405);
    const raw = await readBody(request, MAX_WEBHOOK_BYTES);
    if (raw === null) return fail('INVALID_REQUEST', 'Request too large.', 413);
    const signature = request.headers.get('webhook-signature');
    const sharedSecret = request.headers.get('cf-webhook-auth');
    const at = now();
    const nowSeconds = Math.floor(at.getTime() / 1000);
    const ready = Boolean(store && cloudflare);

    let kind;
    if (signature !== null) {
      if (!streamWebhookSecret || !ready) return fail('PROVIDER_UNAVAILABLE', 'Stream webhooks are not configured.');
      const result = await verifyStreamSignature({
        header: signature, rawBody: raw, secret: streamWebhookSecret, nowSeconds, toleranceSeconds: WEBHOOK_TOLERANCE_SECONDS,
      });
      if (result !== 'ok') return fail('UNAUTHENTICATED', result === 'stale' ? 'Stale webhook.' : 'Invalid webhook signature.');
      kind = 'recording';
    } else if (sharedSecret !== null) {
      if (!notificationWebhookSecret || !ready) return fail('PROVIDER_UNAVAILABLE', 'Live input notifications are not configured.');
      if (!(await notificationSecretMatches(sharedSecret, notificationWebhookSecret))) {
        return fail('UNAUTHENTICATED', 'Invalid webhook secret.');
      }
      kind = 'live-input';
    } else {
      return fail('UNAUTHENTICATED', 'Webhook authentication required.');
    }

    const payload = parseJsonObject(raw);
    if (!payload) return fail('INVALID_REQUEST', 'A JSON object body is required.');
    if (kind === 'live-input') {
      if (typeof payload.ts !== 'number' || !Number.isFinite(payload.ts)) return fail('INVALID_REQUEST', 'Missing ts.');
      if (Math.abs(nowSeconds - payload.ts) > NOTIFICATION_TOLERANCE_SECONDS) return fail('UNAUTHENTICATED', 'Stale webhook.');
    }

    try {
      const outcome = kind === 'recording'
        ? await handleRecording({ store, cloudflare }, payload, at)
        : await handleLiveInputEvent({ store, cloudflare }, payload, at);
      return json(200, { received: true, outcome });
    } catch {
      log?.('stream-webhook.failed', { kind });
      // 5xx lets Cloudflare retry where it supports retries.
      return fail('PROVIDER_UNAVAILABLE', 'Webhook could not be processed.');
    }
  };
}

/**
 * Cloudflare's fatal live input errors (troubleshooting docs, 2026-12-14).
 * Everything else (ERR_GOP_OUT_OF_RANGE, ERR_UNHEALTHY, ERR_LIVE_INPUT_LLHLS_INCOMPATIBLE)
 * is a warning: the publisher stays connected and no `connected` follows, so
 * changing the status would leave the stream stuck on RECONNECTING.
 */
const FATAL_LIVE_INPUT_ERRORS = new Set([
  'ERR_UNSUPPORTED_VIDEO_CODEC',
  'ERR_UNSUPPORTED_AUDIO_CODEC',
  'ERR_STORAGE_QUOTA_EXHAUSTED',
  'ERR_MISSING_SUBSCRIPTION',
]);

/** Error code from a live_input.errored payload, if present and well formed. */
function liveInputErrorCode(data) {
  const code = data?.live_input_errored?.error?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : undefined;
}

async function handleLiveInputEvent({ store, cloudflare }, payload, now) {
  const data = payload.data;
  const inputId = data?.input_id;
  const eventType = data?.event_type;
  if (typeof inputId !== 'string' || !PROVIDER_UID_PATTERN.test(inputId) || typeof eventType !== 'string') return 'ignored';
  const stream = await store.findStreamByInputId(inputId);
  if (!stream) return 'ignored';
  const at = now.toISOString();
  if (eventType === 'live_input.errored') {
    // Ops: keep the last provider error on every stream we know, ended or not.
    await store.updateStream(stream.id, { last_error_code: liveInputErrorCode(data) ?? 'ERR_UNKNOWN', last_error_at: at, updated_at: at });
  }
  if (!isActiveStatus(stream.status)) return 'ignored';
  switch (eventType) {
    case 'live_input.connected':
      if (exceedsMaxDuration(stream, now)) {
        await endStream({ store, cloudflare }, stream, { reason: 'EXPIRED', at: now });
        return 'ended-max-duration';
      }
      await store.updateStream(stream.id, { status: 'LIVE', started_at: stream.started_at ?? at, updated_at: at },
        { statuses: ACTIVE_STREAM_STATUSES });
      return 'live';
    case 'live_input.errored':
      // Warnings leave the stream as it is. A fatal error (or one without a
      // code) is treated like a drop; the sweep ends it if nothing recovers.
      if (!FATAL_LIVE_INPUT_ERRORS.has(liveInputErrorCode(data) ?? 'ERR_UNKNOWN_FATAL')) return 'warning';
      if (stream.status !== 'LIVE') return 'ignored';
      await store.updateStream(stream.id, { status: 'RECONNECTING', updated_at: at }, { statuses: ['LIVE'] });
      return 'reconnecting';
    case 'live_input.disconnected':
      if (stream.status !== 'LIVE') return 'ignored';
      await store.updateStream(stream.id, { status: 'RECONNECTING', updated_at: at }, { statuses: ['LIVE'] });
      return 'reconnecting';
    default:
      return 'ignored';
  }
}

async function handleRecording({ store, cloudflare }, video, now) {
  const { uid, liveInput, readyToStream } = video;
  if (typeof uid !== 'string' || !PROVIDER_UID_PATTERN.test(uid)) return 'ignored';
  if (typeof liveInput !== 'string' || !PROVIDER_UID_PATTERN.test(liveInput)) return 'ignored';
  if (video.status?.state !== 'ready' || readyToStream !== true) return 'ignored';
  const stream = await store.findStreamByInputId(liveInput);
  if (!stream) return 'ignored';
  // Built from our own customer code rather than trusting a URL in the payload.
  // A reconnect after the recording timeout produces a new recording; the latest ready one wins.
  await store.updateStream(stream.id, { replay_url: cloudflare.playbackUrl(uid), recording_id: uid, updated_at: now.toISOString() });
  return 'replay-ready';
}
