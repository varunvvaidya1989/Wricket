import { ProviderError } from '../_shared/streaming/cloudflare.mjs';
import {
  MIN_SWEEP_SECRET_LENGTH, STREAM_LIMITS, SWEEP_BATCH_SIZE, SWEEP_CONCURRENCY, SWEEP_CREATED_SECONDS, SWEEP_RECONNECTING_SECONDS,
} from '../_shared/streaming/constants.mjs';
import { bearerToken, exceedsMaxDuration, fail, isActiveStatus, isPastGrace, json, toUsage, youtubeWatchUrl } from '../_shared/streaming/http.mjs';
import { endStream, forEachWithConcurrency } from '../_shared/streaming/lifecycle.mjs';
import { sharedSecretMatches } from '../_shared/streaming/webhookAuth.mjs';
import { hasReason } from '../_shared/youtube/errors.mjs';
import { channelOf } from '../_shared/youtube/live.mjs';

/**
 * stream-sweep: server-side expiry, called by pg_cron (app_private.request_stream_sweep)
 * with `Authorization: Bearer <STREAM_SWEEP_SECRET>`. Ends active streams that are:
 *   (a) RECONNECTING for longer than the reconnect grace plus a margin,
 *   (b) CREATED and never connected after 15 minutes, or
 *   (c) past STREAM_LIMITS.maxDurationMinutes          -> end_reason EXPIRED;
 *   (d) LIVE/RECONNECTING while the paying account is past its monthly
 *       allowance plus STREAM_LIMITS.budgetGraceMinutes -> end_reason ALLOWANCE.
 * Up to SWEEP_BATCH_SIZE rows per run, SWEEP_CONCURRENCY at a time. Each row is
 * re-read, the Cloudflare input disabled, then the row marked ENDED. If
 * Cloudflare is unreachable the row is left for the next run. Idempotent.
 *
 * YouTube has no webhook: first, active YouTube streams are reconciled with
 * liveBroadcasts.list (one call per channel per run, 50 ids per call):
 * live -> LIVE (+ started_at); complete -> ENDED (USER, replay_url = watch URL);
 * revoked or gone -> ENDED (PROVIDER). The expiry rules above then apply to
 * YouTube rows too (a broadcast still CREATED after 15 min is deleted).
 */
export function createStreamSweepHandler({ store, cloudflare, youtube = null, sweepSecret, now = () => new Date(), log }) {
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
    let youtubeCounts = null;
    if (youtube) {
      // Isolated: a YouTube or connection problem never stops Cloudflare expiry below.
      try {
        youtubeCounts = await reconcileYouTube({ store, youtube, log }, at);
      } catch {
        youtubeCounts = { checked: 0, updated: 0, failed: 1 };
        log?.('stream-sweep.youtube_failed', {});
      }
    }
    try {
      const [timed, overBudget] = await Promise.all([
        store.listSweepCandidates({
          reconnectingBefore: before(SWEEP_RECONNECTING_SECONDS),
          createdBefore: before(SWEEP_CREATED_SECONDS),
          startedBefore: before(STREAM_LIMITS.maxDurationMinutes * 60),
        }, SWEEP_BATCH_SIZE),
        store.listOverBudgetStreamIds(SWEEP_BATCH_SIZE),
      ]);
      const overBudgetIds = new Set(overBudget);
      const ids = [...new Set([...timed.map(row => row.id), ...overBudget])].slice(0, SWEEP_BATCH_SIZE);

      await forEachWithConcurrency(ids, SWEEP_CONCURRENCY, async id => {
        counts.checked += 1;
        // Re-read: the phone may have reconnected since the list was taken.
        const stream = await store.getStream(id);
        let reason = stream && isExpired(stream, at) ? 'EXPIRED' : null;
        if (!reason && stream && overBudgetIds.has(id) && isActiveStatus(stream.status) && stream.status !== 'CREATED'
          && stream.billing_owner_id && isPastGrace(toUsage(await store.getUsage(stream.billing_owner_id)))) {
          reason = 'ALLOWANCE';
        }
        if (!stream || !reason) { counts.skipped += 1; return; }
        let ended;
        try {
          ({ ended } = await endStream({ store, cloudflare, youtube, log }, stream, { reason, at }));
        } catch (error) {
          // YouTube rows never abort the run (their connection lookups can fail too).
          if (!(error instanceof ProviderError) && stream.provider !== 'YOUTUBE') throw error;
          counts.failed += 1;
          return;
        }
        if (ended) counts.ended += 1;
        else counts.skipped += 1;
      });
    } catch {
      log?.('stream-sweep.failed', counts);
      return fail('PROVIDER_UNAVAILABLE', 'Stream sweep could not complete.');
    }
    const result = youtubeCounts?.checked || youtubeCounts?.failed ? { ...counts, youtube: youtubeCounts } : counts;
    if (counts.ended || counts.failed || youtubeCounts?.updated || youtubeCounts?.failed) log?.('stream-sweep.completed', result);
    return json(200, result);
  };
}

/** Same rules as the time-based candidate query, re-checked on the fresh row. */
export function isExpired(stream, at) {
  if (!isActiveStatus(stream.status)) return false;
  const age = iso => (iso ? (at.getTime() - Date.parse(iso)) / 1000 : 0);
  if (stream.status === 'RECONNECTING' && age(stream.status_changed_at) > SWEEP_RECONNECTING_SECONDS) return true;
  if (stream.status === 'CREATED' && age(stream.created_at) > SWEEP_CREATED_SECONDS) return true;
  return exceedsMaxDuration(stream, at);
}

/** Organiser-channel failures that will not heal by themselves. */
const PERMANENT_ORGANISER_REASONS = Object.freeze(['connectionMissing', 'invalid_grant', 'tokenUnreadable']);

/** Brings active YouTube rows in line with their broadcasts' lifecycle. A channel that cannot be read is skipped. */
async function reconcileYouTube({ store, youtube, log }, at) {
  const counts = { checked: 0, updated: 0, failed: 0 };
  const rows = await store.listActiveYouTubeStreams(SWEEP_BATCH_SIZE);
  const groups = new Map();
  for (const row of rows) {
    const channel = channelOf(row);
    const key = `${channel.kind}:${channel.connectionId ?? ''}`;
    if (!groups.has(key)) groups.set(key, { channel, rows: [] });
    groups.get(key).rows.push(row);
  }
  await forEachWithConcurrency([...groups.values()], SWEEP_CONCURRENCY, async ({ channel, rows: channelRows }) => {
    let states;
    try {
      states = await youtube.listBroadcasts(channel, channelRows.map(row => row.youtube_video_id));
    } catch (error) {
      const permanent = channel.kind === 'ORGANISER' && hasReason(error, PERMANENT_ORGANISER_REASONS);
      log?.('stream-sweep.youtube_unreadable', { kind: channel.kind, reason: error instanceof ProviderError ? error.reason ?? 'provider' : 'backend', permanent });
      if (!permanent) {
        // Transient (Google, database): skip this channel, count it, carry on.
        counts.failed += channelRows.length;
        return;
      }
      // The organiser disconnected or revoked SportStage (or the token cannot be
      // read): nobody can manage these broadcasts any more, so end the rows here
      // instead of leaving them LIVE until the maximum length.
      const reason = hasReason(error, 'tokenUnreadable') ? 'EXPIRED' : 'USER';
      for (const row of channelRows) {
        counts.checked += 1;
        try {
          const updated = await store.updateStream(row.id, {
            status: 'ENDED', ended_at: at.toISOString(), end_reason: reason, updated_at: at.toISOString(),
            ...(row.started_at ? { replay_url: youtubeWatchUrl(row.youtube_video_id) } : {}),
          }, { statuses: ['CREATED', 'LIVE', 'RECONNECTING'] });
          if (updated) counts.updated += 1;
        } catch {
          counts.failed += 1;
        }
      }
      return;
    }
    for (const row of channelRows) {
      counts.checked += 1;
      const patch = youtubePatch(row, states[row.youtube_video_id], at);
      if (!patch) continue;
      try {
        const updated = await store.updateStream(row.id, { ...patch, updated_at: at.toISOString() }, { statuses: ['CREATED', 'LIVE', 'RECONNECTING'] });
        if (updated) counts.updated += 1;
      } catch {
        counts.failed += 1;
      }
    }
  });
  return counts;
}

function youtubePatch(row, state, at) {
  const iso = at.toISOString();
  if (!state) return { status: 'ENDED', ended_at: iso, end_reason: 'PROVIDER' };
  switch (state.lifeCycleStatus) {
    case 'live':
      return row.status === 'LIVE' ? null : { status: 'LIVE', started_at: row.started_at ?? state.actualStartTime ?? iso };
    case 'complete':
      return {
        status: 'ENDED', ended_at: state.actualEndTime ?? iso, end_reason: 'USER', replay_url: youtubeWatchUrl(row.youtube_video_id),
        ...(row.started_at || !state.actualStartTime ? {} : { started_at: state.actualStartTime }),
      };
    case 'revoked':
      return { status: 'ENDED', ended_at: iso, end_reason: 'PROVIDER' };
    default:
      return null;
  }
}
