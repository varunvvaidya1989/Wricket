import {
  ACTIVE_STREAM_STATUSES, MIN_SWEEP_SECRET_LENGTH, STREAM_LIMITS, SWEEP_BATCH_SIZE, SWEEP_CREATED_SECONDS, SWEEP_RECONNECTING_SECONDS,
} from '../_shared/streaming/constants.mjs';
import { bearerToken, exceedsMaxDuration, fail, isActiveStatus, json } from '../_shared/streaming/http.mjs';
import { sharedSecretMatches } from '../_shared/streaming/webhookAuth.mjs';

/**
 * stream-sweep: server-side expiry, called by pg_cron (app_private.request_stream_sweep)
 * with `Authorization: Bearer <STREAM_SWEEP_SECRET>`. Ends active streams that are:
 *   (a) RECONNECTING for longer than the reconnect grace plus a margin,
 *   (b) CREATED and never connected after 15 minutes, or
 *   (c) past STREAM_LIMITS.maxDurationMinutes.
 * Disables the Cloudflare input first, then marks ENDED. If Cloudflare is
 * unreachable the row is left for the next run. Idempotent.
 */
export function createStreamSweepHandler({ store, cloudflare, sweepSecret, now = () => new Date(), log }) {
  return async request => {
    if (request.method !== 'POST') return fail('INVALID_REQUEST', 'POST required.', 405);
    if (!sweepSecret || sweepSecret.length < MIN_SWEEP_SECRET_LENGTH || !store || !cloudflare) {
      return fail('PROVIDER_UNAVAILABLE', 'Stream sweep is not configured.');
    }
    if (!(await sharedSecretMatches(bearerToken(request), sweepSecret))) {
      return fail('UNAUTHENTICATED', 'Sweep credential required.');
    }
    const at = now();
    const before = seconds => new Date(at.getTime() - seconds * 1000).toISOString();
    const counts = { checked: 0, ended: 0, skipped: 0, failed: 0 };
    try {
      const candidates = await store.listSweepCandidates({
        reconnectingBefore: before(SWEEP_RECONNECTING_SECONDS),
        createdBefore: before(SWEEP_CREATED_SECONDS),
        startedBefore: before(STREAM_LIMITS.maxDurationMinutes * 60),
      }, SWEEP_BATCH_SIZE);
      for (const candidate of candidates) {
        counts.checked += 1;
        // Re-read: the phone may have reconnected since the list was taken.
        const stream = await store.getStream(candidate.id);
        if (!stream || !isExpired(stream, at)) { counts.skipped += 1; continue; }
        if (stream.provider_input_id) {
          try {
            await cloudflare.disableLiveInput(stream.provider_input_id, { streamId: stream.id, matchId: stream.match_id });
          } catch {
            counts.failed += 1;
            continue;
          }
        }
        const iso = at.toISOString();
        const ended = await store.updateStream(stream.id, { status: 'ENDED', ended_at: iso, updated_at: iso },
          { statuses: ACTIVE_STREAM_STATUSES });
        if (ended) counts.ended += 1; else counts.skipped += 1;
      }
    } catch {
      log?.('stream-sweep.failed', counts);
      return fail('PROVIDER_UNAVAILABLE', 'Stream sweep could not complete.');
    }
    if (counts.ended || counts.failed) log?.('stream-sweep.completed', counts);
    return json(200, counts);
  };
}

/** Same rules as the candidate query, re-checked on the fresh row. */
export function isExpired(stream, at) {
  if (!isActiveStatus(stream.status)) return false;
  const age = iso => (iso ? (at.getTime() - Date.parse(iso)) / 1000 : 0);
  if (stream.status === 'RECONNECTING' && age(stream.status_changed_at) > SWEEP_RECONNECTING_SECONDS) return true;
  if (stream.status === 'CREATED' && age(stream.created_at) > SWEEP_CREATED_SECONDS) return true;
  return exceedsMaxDuration(stream, at);
}
