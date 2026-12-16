import { FINISHED_MATCH_STATUSES, STREAMING_SPORTS, STREAM_LIMITS, STREAM_VISIBILITIES } from '../_shared/streaming/constants.mjs';
import { UUID_PATTERN, budgetExceeded, fail, inputIds, json, streamMatchId, streamSport, toMatchStream, toUsage } from '../_shared/streaming/http.mjs';
import { createUserFunction } from '../_shared/streaming/userFunction.mjs';
import { DEFAULT_YOUTUBE_LATENCY, STREAM_PROVIDERS, YOUTUBE_LATENCIES } from '../_shared/youtube/constants.mjs';
import { FallbackFullError } from '../_shared/streaming/store.mjs';
import { FALLBACK_FULL_MESSAGE, chooseYouTubeChannel, provisionYouTube, youtubeUnavailable } from '../_shared/youtube/provision.mjs';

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
 *
 * `provider: 'YOUTUBE'` (docs/streaming/youtube-streaming-requirements.md):
 * PUBLIC only and `madeForKids` required (INVALID_REQUEST otherwise); refused
 * with YOUTUBE_UNAVAILABLE when YouTube is not configured or switched off, the
 * organiser's channel is blocked, or neither the organiser's channel nor the
 * SportStage fallback can take it. Every other check above applies unchanged.
 * Omitted provider = CLOUDFLARE, exactly as before.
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
    const provider = body.provider === undefined ? 'CLOUDFLARE' : body.provider;
    if (!STREAM_PROVIDERS.includes(provider)) return fail('INVALID_REQUEST', 'provider must be CLOUDFLARE or YOUTUBE.');
    if (body.burnedInScore !== undefined && typeof body.burnedInScore !== 'boolean') {
      return fail('INVALID_REQUEST', 'burnedInScore must be true or false.');
    }
    const youtubeRequest = provider === 'YOUTUBE';
    const latency = body.latency === undefined ? DEFAULT_YOUTUBE_LATENCY : body.latency;
    if (youtubeRequest) {
      if (visibility !== 'PUBLIC') return fail('INVALID_REQUEST', 'YouTube live video is for public matches only. Choose public, or stream on SportStage.');
      if (typeof body.madeForKids !== 'boolean') return fail('INVALID_REQUEST', 'Say whether the video is made for kids (madeForKids true or false).');
      if (!YOUTUBE_LATENCIES.includes(latency)) return fail('INVALID_REQUEST', 'latency must be normal, low or ultraLow.');
      if (!deps.youtube?.enabled) return youtubeUnavailable('YouTube live is not available right now. Stream it on SportStage instead.');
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
    if (stream) return respond(deps, await syncBurnedInScore(deps, stream, body, now), now, body.madeForKids);
    if (await deps.store.isModerationBlocked(matchId, sport)) return moderationBlocked();

    const billingOwnerId = await deps.store.getBillingOwner(matchId, sport);
    if (!billingOwnerId) return noBillingOwner();
    const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
    if (await deps.store.countCreatedSince(userId, hourAgo) >= STREAM_LIMITS.createsPerUserPerHour) {
      return fail('RATE_LIMITED', 'Too many live streams started in the last hour. Please wait and try again.');
    }
    const usage = toUsage(await deps.store.getUsage(billingOwnerId));
    if (usage.remainingMinutes <= 0) return budgetExceeded(usage);

    let youtubeFields = {};
    if (youtubeRequest) {
      const choice = await chooseYouTubeChannel(deps, billingOwnerId);
      if (choice.response) return choice.response;
      youtubeFields = {
        youtube_channel_kind: choice.channel.kind, youtube_connection_id: choice.channel.connectionId,
        youtube_channel_title: choice.channel.title, youtube_latency: latency, youtube_made_for_kids: body.madeForKids,
      };
    }
    try {
      stream = await deps.store.insertStream({
        ...(cricket ? { match_id: matchId } : { sport_scoring_match_id: matchId }),
        sport, created_by: userId, provider, status: 'CREATED', visibility, ...youtubeFields,
        ...(body.burnedInScore === true ? { burned_in_score: true } : {}),
      });
    } catch (error) {
      // The database's atomic fallback cap won a race with the count above.
      if (error instanceof FallbackFullError) return youtubeUnavailable(FALLBACK_FULL_MESSAGE);
      throw error;
    }
    // A concurrent create or takedown may have claimed the match's stream slot.
    if (!stream) {
      stream = await deps.store.findActiveStream(matchId, sport);
      if (!stream && await deps.store.isModerationBlocked(matchId, sport)) return moderationBlocked();
    }
    if (!stream) throw new Error('Stream row unavailable');
    const ready = await ensureProvisioned(deps, stream, now, body.madeForKids);
    if (ready.response) return ready.response;
    return json(200, { stream: toMatchStream(ready.stream), usage });
  });
}

// Tournament owner and match creator are both gone: nobody's minutes to use.
function noBillingOwner() {
  return fail('FORBIDDEN', 'This match has no owner whose streaming minutes can be used. Contact support for help.');
}

function moderationBlocked() {
  return fail('FORBIDDEN', 'SportStage stopped live streaming for this match. Contact support for help.');
}

/**
 * Provider resources for a CREATED row: a Cloudflare live input, or a YouTube
 * broadcast (made-for-kids from the row; a request's value only for rows
 * from before that column was stored). Returns { stream } or { response }.
 */
async function ensureProvisioned(deps, stream, now, requestMadeForKids) {
  if (stream.provider === 'YOUTUBE') {
    if (stream.youtube_video_id || stream.status !== 'CREATED') return { stream };
    if (!deps.youtube?.enabled) return { response: youtubeUnavailable('YouTube live is not available right now. Please try again later.') };
    return provisionYouTube(deps, stream, now, stream.youtube_made_for_kids ?? requestMadeForKids === true);
  }
  return { stream: stream.provider_input_id ? stream : await provision(deps, stream, now) };
}

/**
 * A reused stream follows the current streaming phone: burned_in_score is
 * what this request says (absent = no burn-in), so viewers never hide their
 * score bar for a phone that is not drawing it.
 */
async function syncBurnedInScore(deps, stream, body, now) {
  const wanted = body.burnedInScore === true;
  if (Boolean(stream.burned_in_score) === wanted) return stream;
  const updated = await deps.store.updateStream(stream.id, { burned_in_score: wanted, updated_at: now.toISOString() },
    { statuses: ['CREATED', 'LIVE', 'RECONNECTING'] });
  return updated ?? stream;
}

async function respond(deps, stream, now, requestMadeForKids) {
  const ready = await ensureProvisioned(deps, stream, now, requestMadeForKids);
  if (ready.response) return ready.response;
  const current = ready.stream;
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
