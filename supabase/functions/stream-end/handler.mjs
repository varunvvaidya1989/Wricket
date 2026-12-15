import { json, toMatchStream } from '../_shared/streaming/http.mjs';
import { endStream } from '../_shared/streaming/lifecycle.mjs';
import { createUserFunction, loadAuthorisedStream } from '../_shared/streaming/userFunction.mjs';

/**
 * stream-end: disables the live input (Cloudflare drops the broadcast and
 * rejects reconnects) and marks the stream ENDED with end_reason USER.
 * Idempotent: an ended or failed stream is returned unchanged with 200.
 */
export function createStreamEndHandler(deps) {
  return createUserFunction('stream-end', deps, async ({ body, token, userId, now }) => {
    const { stream, response } = await loadAuthorisedStream(deps, body, token);
    if (response) return response;
    // Disable first: if Cloudflare is unreachable the stream stays active and the caller retries.
    const { stream: current } = await endStream(deps, stream, { reason: 'USER', at: now, endedBy: userId });
    return json(200, { stream: toMatchStream(current) });
  });
}
