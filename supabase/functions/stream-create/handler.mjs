import { FINISHED_MATCH_STATUSES, STREAM_VISIBILITIES } from '../_shared/streaming/constants.mjs';
import { UUID_PATTERN, fail, json, toMatchStream } from '../_shared/streaming/http.mjs';
import { createUserFunction } from '../_shared/streaming/userFunction.mjs';

/**
 * stream-create: the match's scorer or organiser creates the live input.
 * Idempotent per match: returns the active stream when one exists. The row is
 * inserted before the provider call so the one-active-per-match index (not the
 * provider) decides concurrent requests. Ingest credentials are never returned.
 */
export function createStreamCreateHandler(deps) {
  return createUserFunction('stream-create', deps, async ({ body, token, userId, now }) => {
    const { matchId, visibility } = body;
    if (typeof matchId !== 'string' || !UUID_PATTERN.test(matchId)) {
      return fail('INVALID_REQUEST', 'A valid matchId is required.');
    }
    if (!STREAM_VISIBILITIES.includes(visibility)) {
      return fail('INVALID_REQUEST', 'visibility must be PUBLIC, TOURNAMENT or FOLLOWERS.');
    }
    if (!(await deps.auth.canStream(token, matchId))) {
      return fail('FORBIDDEN', 'Only the match scorer or a tournament organiser can stream this match.');
    }
    const match = await deps.store.getMatch(matchId);
    if (!match) return fail('NOT_FOUND', 'Match not found.');
    if (FINISHED_MATCH_STATUSES.includes(match.status)) {
      return fail('INVALID_REQUEST', 'This match has finished and cannot be streamed.');
    }

    let stream = await deps.store.findActiveStream(matchId);
    if (!stream) {
      stream = await deps.store.insertStream({
        match_id: matchId, sport: 'CRICKET', created_by: userId, provider: 'CLOUDFLARE', status: 'CREATED', visibility,
      });
      // Another request won the one-active-stream index: return its stream.
      stream ??= await deps.store.findActiveStream(matchId);
      if (!stream) throw new Error('Stream row unavailable');
    }
    if (stream.provider_input_id) return json(200, { stream: toMatchStream(stream) });
    return json(200, { stream: toMatchStream(await provision(deps, stream, now)) });
  });
}

async function provision(deps, stream, now) {
  const at = now.toISOString();
  const ids = { streamId: stream.id, matchId: stream.match_id };
  let input;
  try {
    input = await deps.cloudflare.createLiveInput(ids);
  } catch (error) {
    // Free the match for a retry. Guarded so a concurrent success is not overwritten.
    await deps.store.updateStream(stream.id, { status: 'FAILED', ended_at: at, updated_at: at },
      { statuses: ['CREATED'], inputMissing: true }).catch(() => undefined);
    throw error;
  }
  const updated = await deps.store.updateStream(stream.id, {
    provider_input_id: input.uid, playback_url: deps.cloudflare.playbackUrl(input.uid), updated_at: at,
  }, { statuses: ['CREATED'], inputMissing: true });
  if (updated) return updated;
  // A concurrent request attached its input first, or the stream was ended: drop ours.
  await deps.cloudflare.deleteLiveInput(input.uid).catch(() => undefined);
  const current = await deps.store.getStream(stream.id);
  if (!current) throw new Error('Stream row unavailable');
  return current;
}
