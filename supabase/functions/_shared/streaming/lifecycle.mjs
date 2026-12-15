import { ACTIVE_STREAM_STATUSES } from './constants.mjs';
import { inputIds, isActiveStatus } from './http.mjs';

/**
 * Ends an active stream: disables the Cloudflare input first (it rejects the
 * publisher and ends the broadcast), then marks the row ENDED with the reason.
 * If Cloudflare is unreachable this throws and the row stays active, so the
 * caller can retry. Ended/failed streams are returned unchanged.
 * Returns { stream: current row, ended: whether this call ended it }.
 */
export async function endStream({ store, cloudflare }, stream, { reason, at, note = null, endedBy = null }) {
  if (!isActiveStatus(stream.status)) return { stream, ended: false };
  if (stream.provider_input_id) await cloudflare.disableLiveInput(stream.provider_input_id, inputIds(stream));
  const iso = at.toISOString();
  const ended = await store.updateStream(stream.id, {
    status: 'ENDED', ended_at: iso, updated_at: iso, end_reason: reason,
    ...(note !== null ? { end_note: note } : {}), ...(endedBy !== null ? { ended_by: endedBy } : {}),
  }, { statuses: ACTIVE_STREAM_STATUSES });
  const current = ended ?? await store.getStream(stream.id);
  if (!current) throw new Error('Stream row unavailable');
  return { stream: current, ended: Boolean(ended) };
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
