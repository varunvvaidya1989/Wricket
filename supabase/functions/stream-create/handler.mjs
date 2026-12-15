import { FINISHED_MATCH_STATUSES, STREAMING_SPORTS, STREAM_LIMITS, STREAM_VISIBILITIES } from '../_shared/streaming/constants.mjs';
import { UUID_PATTERN, budgetExceeded, fail, inputIds, json, streamMatchId, streamSport, toMatchStream, toUsage } from '../_shared/streaming/http.mjs';
import { createUserFunction } from '../_shared/streaming/userFunction.mjs';

/**
 * stream-create: the match's scorer or organiser creates the live input.
 * Idempotent per match: returns the active stream when one exists. The row is
 * inserted before the provider call so the one-active-per-match index (not the
 * provider) decides concurrent requests. Ingest credentials are never returned.
 *
 * Spend controls (new streams only): RATE_LIMITED when the caller created
 * STREAM_LIMITS.createsPerUserPerHour streams in the last hour;
 * MINUTES_BUDGET_EXCEEDED (with usage) when the paying account has no minutes
 * left this month. The response carries that account's usage.
 *
 * `sport` defaults to CRICKET (older apps send none) and must be in
 * STREAMING_SPORTS, else SPORT_NOT_AVAILABLE. Racquet sports link the row to
 * public.sport_scoring_matches: no FOLLOWERS audience, and a friendly (no
 * competition) streams to its players only (TOURNAMENT).
 */
export function createStreamCreateHandler(deps) {
  return createUserFunction('stream-create', deps, async ({ body, token, userId, now }) => {
    const { matchId, visibility } = body;
    const sport = body.sport === undefined ? 'CRICKET' : body.sport;
    if (typeof matchId !== 'string' || !UUID_PATTERN.test(matchId)) {
      return fail('INVALID_REQUEST', 'A valid matchId is required.');
    }
    if (!STREAM_VISIBILITIES.includes(visibility)) {
      return fail('INVALID_REQUEST', 'visibility must be PUBLIC, TOURNAMENT or FOLLOWERS.');
    }
    if (typeof sport !== 'string') return fail('INVALID_REQUEST', 'sport must be a sport code.');
    if (!STREAMING_SPORTS.includes(sport)) {
      return fail('SPORT_NOT_AVAILABLE', 'Live video is not available for this sport yet.');
    }
    const cricket = sport === 'CRICKET';
    if (!cricket && visibility === 'FOLLOWERS') {
      return fail('INVALID_REQUEST', 'Followers-only live video is not available for this sport. Choose public or players and organisers.');
    }
    // Permission before any lookup, so a match's existence never leaks.
    if (!(await deps.auth.canStream(token, matchId, sport))) {
      return fail('FORBIDDEN', 'Only the match scorer or a tournament organiser can stream this match.');
    }
    const match = cricket ? await deps.store.getMatch(matchId) : await deps.store.getSportMatch(matchId);
    if (!match) return fail('NOT_FOUND', 'Match not found.');
    if (!cricket && match.sport !== sport) {
      return fail('INVALID_REQUEST', 'This match belongs to a different sport.');
    }
    if (FINISHED_MATCH_STATUSES.includes(match.status)) {
      return fail('INVALID_REQUEST', 'This match has finished and cannot be streamed.');
    }
    if (!cricket && match.friendly && visibility === 'PUBLIC') {
      return fail('INVALID_REQUEST', 'A friendly match can only be streamed to its players. Choose players and organisers.');
    }

    let stream = await deps.store.findActiveStream(matchId, sport);
    if (stream) return respond(deps, stream, now);
    if (await deps.store.isModerationBlocked(matchId, sport)) return moderationBlocked();

    const billingOwnerId = await deps.store.getBillingOwner(matchId, sport);
    if (!billingOwnerId) return noBillingOwner();
    const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
    if (await deps.store.countCreatedSince(userId, hourAgo) >= STREAM_LIMITS.createsPerUserPerHour) {
      return fail('RATE_LIMITED', 'Too many live streams started in the last hour. Please wait and try again.');
    }
    const usage = toUsage(await deps.store.getUsage(billingOwnerId));
    if (usage.remainingMinutes <= 0) return budgetExceeded(usage);

    stream = await deps.store.insertStream({
      ...(cricket ? { match_id: matchId } : { sport_scoring_match_id: matchId }),
      sport, created_by: userId, provider: 'CLOUDFLARE', status: 'CREATED', visibility,
    });
    // A concurrent create or takedown may have claimed the match's stream slot.
    if (!stream) {
      stream = await deps.store.findActiveStream(matchId, sport);
      if (!stream && await deps.store.isModerationBlocked(matchId, sport)) return moderationBlocked();
    }
    if (!stream) throw new Error('Stream row unavailable');
    if (!stream.provider_input_id) stream = await provision(deps, stream, now);
    return json(200, { stream: toMatchStream(stream), usage });
  });
}

// Tournament owner and match creator are both gone: nobody's minutes to use.
function noBillingOwner() {
  return fail('FORBIDDEN', 'This match has no owner whose streaming minutes can be used. Contact support for help.');
}

function moderationBlocked() {
  return fail('FORBIDDEN', 'SportStage stopped live streaming for this match. Contact support for help.');
}

async function respond(deps, stream, now) {
  const current = stream.provider_input_id ? stream : await provision(deps, stream, now);
  const billingOwnerId = current.billing_owner_id ?? await deps.store.getBillingOwner(streamMatchId(current), streamSport(current));
  if (!billingOwnerId) return noBillingOwner();
  return json(200, { stream: toMatchStream(current), usage: toUsage(await deps.store.getUsage(billingOwnerId)) });
}

async function provision(deps, stream, now) {
  const at = now.toISOString();
  let input;
  try {
    // Non-public streams require signed URLs for live playback and recordings.
    input = await deps.cloudflare.createLiveInput(inputIds(stream));
  } catch (error) {
    // Free the match for a retry. Guarded so a concurrent success is not overwritten.
    await deps.store.updateStream(stream.id, { status: 'FAILED', ended_at: at, updated_at: at, end_reason: 'PROVIDER' },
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
