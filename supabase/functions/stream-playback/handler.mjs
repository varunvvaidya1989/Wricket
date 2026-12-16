import { STREAM_LIMITS, requiresSignedPlayback } from '../_shared/streaming/constants.mjs';
import { UUID_PATTERN, fail, isActiveStatus, json } from '../_shared/streaming/http.mjs';
import { createUserFunction } from '../_shared/streaming/userFunction.mjs';

/**
 * stream-playback: a playback URL for a stream the caller may watch.
 * - The stream must be readable by the caller under match_streams RLS, checked
 *   with the caller's own JWT; otherwise NOT_FOUND (existence is not revealed).
 * - kind 'live' plays the live input (stream must be active); 'replay' plays the
 *   latest ready recording.
 * - PUBLIC streams get their plain, CDN-cacheable URL (no signing, works without
 *   the signing secrets), so clients may call this for any stream.
 * - TOURNAMENT/FOLLOWERS streams get a URL with a token signed locally (RS256)
 *   valid for STREAM_LIMITS.playbackTokenMinutes. No Cloudflare call per viewer.
 *   Missing signing secrets -> 503 PROVIDER_UNAVAILABLE.
 */
export function createStreamPlaybackHandler(deps) {
  return createUserFunction('stream-playback', deps, async ({ body, token, now }) => {
    const { streamId, kind } = body;
    if (typeof streamId !== 'string' || !UUID_PATTERN.test(streamId)) {
      return fail('INVALID_REQUEST', 'A valid streamId is required.');
    }
    if (kind !== 'live' && kind !== 'replay') return fail('INVALID_REQUEST', "kind must be 'live' or 'replay'.");
    if (!(await deps.auth.canViewStream(token, streamId))) return fail('NOT_FOUND', 'Stream not found.');
    const stream = await deps.store.getStream(streamId);
    if (!stream) return fail('NOT_FOUND', 'Stream not found.');

    // YouTube streams play in the YouTube player (MatchStream.youtube), never over HLS.
    if (stream.provider === 'YOUTUBE') return fail('INVALID_REQUEST', 'This stream plays on YouTube.');

    let uid;
    if (kind === 'live') {
      if (!isActiveStatus(stream.status)) return fail('ALREADY_ENDED', 'This stream has ended.');
      uid = stream.provider_input_id;
      if (!uid) return fail('PROVIDER_UNAVAILABLE', 'The stream is still being prepared. Please try again.');
    } else {
      uid = stream.recording_id;
      if (!uid) return fail('NOT_FOUND', 'No recording is available yet.');
    }

    const nowSeconds = Math.floor(now.getTime() / 1000);
    const expiresAtSeconds = nowSeconds + STREAM_LIMITS.playbackTokenMinutes * 60;
    const expiresAt = new Date(expiresAtSeconds * 1000).toISOString();
    if (!requiresSignedPlayback(stream.visibility)) return json(200, { url: deps.cloudflare.playbackUrl(uid), expiresAt });
    if (!deps.signer) return fail('PROVIDER_UNAVAILABLE', 'Private playback is not available right now.');
    const signed = await deps.signer.sign(uid, expiresAtSeconds, nowSeconds);
    return json(200, { url: deps.cloudflare.playbackUrl(signed), expiresAt });
  });
}
