import { ACTIVE_STREAM_STATUSES } from '../_shared/streaming/constants.mjs';
import { isActiveStatus, json, toMatchStream } from '../_shared/streaming/http.mjs';
import { createUserFunction, loadAuthorisedStream } from '../_shared/streaming/userFunction.mjs';

/**
 * stream-end: disables the live input (Cloudflare drops the broadcast and
 * rejects reconnects) and marks the stream ENDED. Idempotent: an ended or
 * failed stream is returned unchanged.
 */
export function createStreamEndHandler(deps) {
  return createUserFunction('stream-end', deps, async ({ body, token, now }) => {
    const { stream, response } = await loadAuthorisedStream(deps, body, token);
    if (response) return response;
    if (!isActiveStatus(stream.status)) return json(200, { stream: toMatchStream(stream) });
    // Disable first: if Cloudflare is unreachable the stream stays active and the caller retries.
    if (stream.provider_input_id) {
      await deps.cloudflare.disableLiveInput(stream.provider_input_id, { streamId: stream.id, matchId: stream.match_id });
    }
    const at = now.toISOString();
    const ended = await deps.store.updateStream(stream.id, { status: 'ENDED', ended_at: at, updated_at: at },
      { statuses: ACTIVE_STREAM_STATUSES });
    const current = ended ?? await deps.store.getStream(stream.id);
    if (!current) throw new Error('Stream row unavailable');
    return json(200, { stream: toMatchStream(current) });
  });
}
