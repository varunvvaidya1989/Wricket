import { channelOf } from '../youtube/live.mjs';
import { hasReason } from '../youtube/errors.mjs';
import { ACTIVE_STREAM_STATUSES } from './constants.mjs';
import { inputIds, isActiveStatus, youtubeWatchUrl } from './http.mjs';

/**
 * Ends an active stream, provider first, then marks the row ENDED with the reason.
 * - Cloudflare: disables the live input (rejects the publisher, ends the broadcast).
 * - YouTube: transition(complete), or delete a broadcast that never went live.
 *   The watch URL becomes replay_url (the app's "Watch replay"), unless the
 *   broadcast was deleted or is gone.
 * If the provider is unreachable this throws and the row stays active, so the
 * caller can retry. Ended/failed streams are returned unchanged.
 * Returns { stream: current row, ended: whether this call ended it }.
 */
export async function endStream({ store, cloudflare, youtube, log }, stream, { reason, at, note = null, endedBy = null }) {
  if (!isActiveStatus(stream.status)) return { stream, ended: false };
  const extra = {};
  if (stream.provider === 'YOUTUBE') {
    if (stream.youtube_video_id) {
      const outcome = await endYouTubeBroadcast(youtube, stream, log);
      if (outcome === 'completed' || outcome === 'already-complete' || (outcome === 'unreachable' && stream.started_at)) {
        extra.replay_url = youtubeWatchUrl(stream.youtube_video_id);
      }
    }
  } else if (stream.provider_input_id) {
    await cloudflare.disableLiveInput(stream.provider_input_id, inputIds(stream));
  }
  const iso = at.toISOString();
  const ended = await store.updateStream(stream.id, {
    status: 'ENDED', ended_at: iso, updated_at: iso, end_reason: reason, ...extra,
    ...(note !== null ? { end_note: note } : {}), ...(endedBy !== null ? { ended_by: endedBy } : {}),
  }, { statuses: ACTIVE_STREAM_STATUSES });
  const current = ended ?? await store.getStream(stream.id);
  if (!current) throw new Error('Stream row unavailable');
  return { stream: current, ended: Boolean(ended) };
}

/**
 * 'completed' | 'already-complete' | 'deleted' | 'missing' | 'unreachable'.
 * Unreachable: YouTube is not configured any more, or the organiser
 * disconnected (no token to act with); the row is still ended here.
 */
async function endYouTubeBroadcast(youtube, stream, log) {
  if (!youtube) {
    log?.('youtube.end.unconfigured', { streamId: stream.id });
    return 'unreachable';
  }
  const channel = channelOf(stream);
  try {
    return await youtube.endBroadcast(channel, stream.youtube_video_id);
  } catch (error) {
    if (channel.kind === 'ORGANISER' && hasReason(error, ['connectionMissing', 'invalid_grant', 'tokenUnreadable'])) {
      log?.('youtube.end.organiser_unreachable', { streamId: stream.id, reason: error.reason });
      return 'unreachable';
    }
    throw error;
  }
}

/** Runs fn over items with at most `limit` in flight. Rethrows the first error after all settle. */
export async function forEachWithConcurrency(items, limit, fn) {
  let next = 0;
  let firstError = null;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      try {
        await fn(item);
      } catch (error) {
        firstError ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (firstError) throw firstError.error;
}
