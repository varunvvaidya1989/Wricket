import { fail } from '../streaming/http.mjs';
import { FallbackFullError } from '../streaming/store.mjs';
import {
  SPORTSTAGE_WEB_URL, YOUTUBE_BLOCKED_REASONS, YOUTUBE_DESCRIPTION_MAX, YOUTUBE_NOT_LIVE_REASONS, YOUTUBE_NO_EMBED_REASONS,
  YOUTUBE_RECONNECT_REASON, YOUTUBE_TITLE_MAX,
} from './constants.mjs';
import { hasReason } from './errors.mjs';

/** Organiser-channel failures that may move the match to the SportStage channel (never "blocked"). */
const FALLBACK_REASONS = Object.freeze([...YOUTUBE_NO_EMBED_REASONS, ...YOUTUBE_NOT_LIVE_REASONS, YOUTUBE_RECONNECT_REASON, 'connectionMissing']);

export function youtubeUnavailable(error) {
  return fail('YOUTUBE_UNAVAILABLE', error);
}

const BLOCKED_MESSAGE = 'YouTube has restricted live streaming on the organiser\'s channel, so this match cannot go live on YouTube. Stream it on SportStage instead, or resolve the restriction in YouTube Studio.';
const FALLBACK_OFF_MESSAGE = 'YouTube live is not available for this match: the organiser\'s YouTube channel is not ready and the SportStage channel is not available. Stream it on SportStage instead.';
export const FALLBACK_FULL_MESSAGE = 'The SportStage YouTube channel is busy with other matches right now. Try again later or stream it on SportStage instead.';

/**
 * Which channel carries a new YouTube stream (requirements Y2):
 * - the billing owner's connection when CONNECTED, live and embed ready, not blocked;
 * - a blocked connection: refused, never the fallback (circumvention);
 * - otherwise the SportStage channel, if enabled and under the cap, and the
 *   account or its channel is not recorded as blocked (that record survives
 *   disconnect). The database enforces the cap again atomically on write.
 * Returns { channel: { kind, connectionId, title } } or { response }.
 */
export async function chooseYouTubeChannel({ youtube, store }, billingOwnerId) {
  const connection = await youtube.getConnection(billingOwnerId);
  if (connection?.live_blocked) return { response: youtubeUnavailable(BLOCKED_MESSAGE) };
  if (connection && connection.status === 'CONNECTED' && connection.live_ready && connection.embed_ready) {
    return { channel: { kind: 'ORGANISER', connectionId: connection.id, title: connection.channel_title ?? null } };
  }
  return chooseFallback({ youtube, store }, billingOwnerId);
}

async function chooseFallback({ youtube, store }, billingOwnerId) {
  if (!youtube.fallback.enabled) return { response: youtubeUnavailable(FALLBACK_OFF_MESSAGE) };
  if (!billingOwnerId || await youtube.isBlocked(billingOwnerId)) return { response: youtubeUnavailable(BLOCKED_MESSAGE) };
  if (await store.countActiveYouTubeFallbackStreams() >= youtube.fallback.maxConcurrent) {
    return { response: youtubeUnavailable(FALLBACK_FULL_MESSAGE) };
  }
  return { channel: { kind: 'SPORTSTAGE', connectionId: null, title: youtube.fallback.channelTitle } };
}

/** "<Team A> vs <Team B> · <competition> · SportStage" (team names only; racquet sports: sport and competition). */
export function youtubeTitle(parts) {
  const clean = value => (typeof value === 'string' ? value.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim() : '');
  const sides = parts?.sides?.map(clean);
  const head = sides && sides[0] && sides[1] ? `${sides[0]} vs ${sides[1]}` : `${clean(parts?.sportName) || 'Live'} match`;
  const competition = clean(parts?.competition);
  const tail = ' · SportStage';
  let title = competition ? `${head} · ${competition}` : head;
  if (title.length + tail.length > YOUTUBE_TITLE_MAX) title = `${title.slice(0, YOUTUBE_TITLE_MAX - tail.length - 1).trimEnd()}…`;
  return `${title}${tail}`;
}

export function youtubeDescription() {
  return `Live score, stats and more on SportStage: ${SPORTSTAGE_WEB_URL}\n\nStreamed with SportStage.`.slice(0, YOUTUBE_DESCRIPTION_MAX);
}

/**
 * Creates the broadcast for a CREATED YouTube row and stores its ids. If the
 * organiser channel refuses because of embedding, live not enabled or a dead
 * token, the connection is updated and the match moves once to the SportStage
 * channel (if enabled and under the cap). A blocked channel ends the row and
 * refuses with YOUTUBE_UNAVAILABLE. Other failures fail the row and rethrow.
 * Returns { stream } or { response }.
 */
export async function provisionYouTube(deps, stream, now, madeForKids) {
  const { store, youtube } = deps;
  const at = now.toISOString();
  const failRow = () => store.updateStream(stream.id, { status: 'FAILED', ended_at: at, updated_at: at, end_reason: 'PROVIDER' },
    { statuses: ['CREATED'], videoMissing: true }).catch(() => undefined);
  const parts = await store.getStreamTitleParts(stream.match_id ?? stream.sport_scoring_match_id, stream.sport ?? 'CRICKET').catch(() => null);
  const options = {
    title: youtubeTitle(parts),
    description: youtubeDescription(),
    madeForKids: madeForKids === true,
    latency: stream.youtube_latency ?? 'low',
    // Required, and must not be in the past: a minute ahead; auto start goes live on ingest.
    scheduledStartTime: new Date(now.getTime() + 60_000).toISOString(),
  };
  let row = stream;
  let channel = { kind: row.youtube_channel_kind, connectionId: row.youtube_connection_id ?? null };
  let created;
  try {
    created = await youtube.createLive(channel, options);
  } catch (error) {
    if (channel.kind !== 'ORGANISER') {
      await failRow();
      throw error;
    }
    if (hasReason(error, YOUTUBE_BLOCKED_REASONS)) {
      if (channel.connectionId) await youtube.markConnection(channel.connectionId, { live_ready: false, embed_ready: false, live_blocked: true }).catch(() => undefined);
      await failRow();
      return { response: youtubeUnavailable(BLOCKED_MESSAGE) };
    }
    if (!hasReason(error, FALLBACK_REASONS)) {
      await failRow();
      throw error;
    }
    if (channel.connectionId && hasReason(error, YOUTUBE_NO_EMBED_REASONS)) {
      await youtube.markConnection(channel.connectionId, { embed_ready: false }).catch(() => undefined);
    } else if (channel.connectionId && hasReason(error, YOUTUBE_NOT_LIVE_REASONS)) {
      await youtube.markConnection(channel.connectionId, { live_ready: false, embed_ready: false }).catch(() => undefined);
    }
    deps.log?.('stream-create.youtube_fallback', { reason: error.reason });
    const fallback = await chooseFallback(deps, stream.billing_owner_id);
    if (fallback.response) {
      await failRow();
      return fallback;
    }
    try {
      row = await store.updateStream(stream.id, {
        youtube_channel_kind: 'SPORTSTAGE', youtube_connection_id: null, youtube_channel_title: fallback.channel.title, updated_at: at,
      }, { statuses: ['CREATED'], videoMissing: true });
    } catch (updateError) {
      if (!(updateError instanceof FallbackFullError)) throw updateError;
      await failRow();
      return { response: youtubeUnavailable(FALLBACK_FULL_MESSAGE) };
    }
    if (!row) return { stream: await currentOrThrow(store, stream.id) };
    channel = { kind: 'SPORTSTAGE', connectionId: null };
    try {
      created = await youtube.createLive(channel, options);
    } catch (retryError) {
      await failRow();
      throw retryError;
    }
  }
  let updated;
  try {
    updated = await store.updateStream(stream.id, {
      youtube_video_id: created.videoId, youtube_stream_id: created.streamId, youtube_embeddable: true, updated_at: at,
    }, { statuses: ['CREATED'], videoMissing: true });
  } catch (error) {
    // Never leave a public scheduled broadcast behind that no row knows about.
    await youtube.deleteLive(channel, created).catch(() => undefined);
    throw error;
  }
  if (updated) return { stream: updated };
  // A concurrent request attached its broadcast first, or the stream was ended: drop ours.
  await youtube.deleteLive(channel, created).catch(() => undefined);
  return { stream: await currentOrThrow(store, stream.id) };
}

async function currentOrThrow(store, id) {
  const current = await store.getStream(id);
  if (!current) throw new Error('Stream row unavailable');
  return current;
}
