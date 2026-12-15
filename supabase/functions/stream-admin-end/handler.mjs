import { MAX_ADMIN_REASON_LENGTH } from '../_shared/streaming/constants.mjs';
import { UUID_PATTERN, fail, json, toMatchStream } from '../_shared/streaming/http.mjs';
import { endStream } from '../_shared/streaming/lifecycle.mjs';
import { createUserFunction } from '../_shared/streaming/userFunction.mjs';

/**
 * stream-admin-end: moderation kill switch. The caller must be a platform admin
 * (app_private.platform_admins, checked with the caller's JWT). Ends any stream
 * like stream-end (input disabled first), with end_reason ADMIN; the free-text
 * reason and the admin are stored server-side only (end_note, ended_by).
 * Idempotent: an ended or failed stream is returned unchanged.
 */
export function createStreamAdminEndHandler(deps) {
  return createUserFunction('stream-admin-end', deps, async ({ body, token, userId, now }) => {
    const { streamId } = body;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (typeof streamId !== 'string' || !UUID_PATTERN.test(streamId)) {
      return fail('INVALID_REQUEST', 'A valid streamId is required.');
    }
    if (!reason || reason.length > MAX_ADMIN_REASON_LENGTH) {
      return fail('INVALID_REQUEST', `A reason of 1 to ${MAX_ADMIN_REASON_LENGTH} characters is required.`);
    }
    if (!(await deps.auth.isPlatformAdmin(token))) return fail('FORBIDDEN', 'Only platform admins can end this stream.');
    const stream = await deps.store.getStream(streamId);
    if (!stream) return fail('NOT_FOUND', 'Stream not found.');
    const { stream: current, ended } = await endStream(deps, stream, { reason: 'ADMIN', at: now, note: reason, endedBy: userId });
    if (ended) deps.log?.('stream-admin-end.ended', { streamId });
    return json(200, { stream: toMatchStream(current) });
  });
}
