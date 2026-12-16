import { MAX_REQUEST_BYTES } from '../_shared/streaming/constants.mjs';
import { CORS_HEADERS, bearerToken, fail, json, parseJsonObject, readBody } from '../_shared/streaming/http.mjs';
import { OAUTH_STATE_TTL_SECONDS, YOUTUBE_FALLBACK_MAX_CONCURRENT, YOUTUBE_RECONNECT_REASON } from '../_shared/youtube/constants.mjs';
import { pkceChallenge, randomToken, sha256Hex } from '../_shared/youtube/crypto.mjs';
import { YouTubeApiError, hasReason } from '../_shared/youtube/errors.mjs';
import { youtubeWatchUrl } from '../_shared/streaming/http.mjs';
import { endStream } from '../_shared/streaming/lifecycle.mjs';
import { connectionCacheKey } from '../_shared/youtube/live.mjs';
import { checkLiveReadiness } from '../_shared/youtube/readiness.mjs';
import { toYouTubeConnection } from '../_shared/youtube/store.mjs';

const ACTIONS = Object.freeze(['start', 'status', 'refresh', 'disconnect', 'complete']);
const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * youtube-connect (signed in). Body { action, returnTo? }:
 * - start: one-time state (stored hashed, 10 min) + PKCE; returns { url } of
 *   Google's consent screen. returnTo 'native' (default) or 'web' picks where
 *   youtube-oauth-callback sends the user afterwards.
 * - status: the caller's YouTubeConnection.
 * - refresh: re-runs the live readiness check (NEEDS_RECONNECT if Google refuses the token).
 * - complete { nonce }: activates the pending connection the OAuth callback
 *   parked, only for the same signed-in account and an unused, unexpired
 *   nonce (login-CSRF guard); replaces any previous connection. Otherwise
 *   INVALID_REQUEST, and the pending connection is discarded and revoked.
 * - refresh is throttled per connection: 60 s apart, 20 per UTC day (RATE_LIMITED).
 * - disconnect: revokes the token at Google (best effort) and deletes the connection.
 *   Active streams on the organiser's channel are ended first (at YouTube while
 *   the token still works, else locally). A YouTube block on the account or
 *   channel is remembered after disconnect.
 * status/refresh/disconnect answer the contract YouTubeConnection plus
 * serviceAvailable (YouTube configured and YOUTUBE_ENABLED) and
 * fallbackAvailable (SportStage channel enabled and under its cap).
 * Never returns or logs tokens.
 *
 * deps: { auth, youtubeStore, youtubeConfig, oauth, api, cipher, streamStore, now?, log? }.
 * youtubeConfig/oauth/api/cipher null = YouTube secrets missing.
 */
export function createYouTubeConnectHandler(deps) {
  const now = deps.now ?? (() => new Date());
  return async request => {
    if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
    if (request.method !== 'POST') return fail('INVALID_REQUEST', 'POST required.', 405);
    const token = bearerToken(request);
    if (!token) return fail('UNAUTHENTICATED', 'Sign in to connect YouTube.');
    if (!deps.auth || !deps.youtubeStore) return fail('PROVIDER_UNAVAILABLE', 'YouTube is not available right now.');
    const raw = await readBody(request, MAX_REQUEST_BYTES);
    if (raw === null) return fail('INVALID_REQUEST', 'Request too large.', 413);
    const body = parseJsonObject(raw);
    if (!body || !ACTIONS.includes(body.action)) return fail('INVALID_REQUEST', 'action must be start, status, refresh, disconnect or complete.');
    if (body.returnTo !== undefined && body.returnTo !== 'native' && body.returnTo !== 'web') {
      return fail('INVALID_REQUEST', "returnTo must be 'native' or 'web'.");
    }
    try {
      const userId = await deps.auth.getUserId(token);
      if (!userId) return fail('UNAUTHENTICATED', 'Your session has expired. Sign in again.');
      switch (body.action) {
        case 'start': return await start(deps, userId, body.returnTo ?? 'native', now());
        case 'status': return await answer(deps, await deps.youtubeStore.getConnection(userId));
        case 'refresh': return await refresh(deps, userId, now());
        case 'complete': return await complete(deps, userId, body.nonce);
        default: return await disconnect(deps, userId, now());
      }
    } catch (error) {
      const provider = error instanceof YouTubeApiError;
      deps.log?.('youtube-connect.failed', { action: body.action, kind: provider ? 'provider' : 'backend', status: provider ? error.status : undefined, reason: provider ? error.reason : undefined });
      return provider
        ? fail('PROVIDER_UNAVAILABLE', 'YouTube did not respond. Please try again.', 502)
        : fail('PROVIDER_UNAVAILABLE', 'YouTube is temporarily unavailable. Please try again.');
    }
  };
}

const serviceAvailable = deps => Boolean(deps.youtubeConfig?.enabled && deps.oauth && deps.api && deps.cipher);

async function fallbackAvailable(deps) {
  if (!serviceAvailable(deps) || !deps.youtubeConfig.fallbackEnabled || !deps.streamStore) return false;
  try {
    return await deps.streamStore.countActiveYouTubeFallbackStreams() < YOUTUBE_FALLBACK_MAX_CONCURRENT;
  } catch {
    return false;
  }
}

async function answer(deps, row) {
  return json(200, { ...toYouTubeConnection(row), serviceAvailable: serviceAvailable(deps), fallbackAvailable: await fallbackAvailable(deps) });
}

const unavailable = () => fail('YOUTUBE_UNAVAILABLE', 'Connecting YouTube is not available right now.');

async function start(deps, userId, returnTo, at) {
  if (!serviceAvailable(deps)) return unavailable();
  const state = randomToken(32);
  const verifier = randomToken(48);
  await deps.youtubeStore.createOAuthState({ stateHash: await sha256Hex(state), accountId: userId, codeVerifier: verifier, returnTo });
  const url = deps.oauth.consentUrl({ state, codeChallenge: await pkceChallenge(verifier) });
  return json(200, { url, expiresAt: new Date(at.getTime() + OAUTH_STATE_TTL_SECONDS * 1000).toISOString() });
}

async function refresh(deps, userId, at) {
  const row = await deps.youtubeStore.getConnection(userId);
  if (!row) return answer(deps, null);
  if (!serviceAvailable(deps)) return unavailable();
  const claim = await deps.youtubeStore.claimReadinessCheck(row.id);
  if (claim === 'too_soon') return fail('RATE_LIMITED', 'The channel was checked less than a minute ago. Please wait a minute and try again.');
  if (claim === 'daily_limit') return fail('RATE_LIMITED', 'The channel has been checked 20 times today. Please try again tomorrow.');
  if (claim !== 'ok') return answer(deps, await deps.youtubeStore.getConnection(userId));
  let accessToken;
  try {
    const refreshToken = await deps.cipher.decrypt({ ciphertext: row.refresh_token_ciphertext, iv: row.refresh_token_iv }, row.account_id);
    accessToken = await deps.oauth.accessToken(connectionCacheKey(row), refreshToken);
  } catch (error) {
    if (!hasReason(error, YOUTUBE_RECONNECT_REASON)) throw error;
    await deps.youtubeStore.updateConnection(row.id, { status: 'NEEDS_RECONNECT' });
    return answer(deps, await deps.youtubeStore.getConnection(userId));
  }
  const readiness = await checkLiveReadiness(deps.api, accessToken, { now: at, log: deps.log });
  await deps.youtubeStore.updateConnection(row.id, {
    live_ready: readiness.liveReady, embed_ready: readiness.embedReady, live_blocked: readiness.liveBlocked,
  });
  return answer(deps, await deps.youtubeStore.getConnection(userId));
}

const INVALID_COMPLETION = 'This YouTube connection link has expired, was already used or belongs to another SportStage account. Connect YouTube again.';

async function complete(deps, userId, nonce) {
  if (typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) return fail('INVALID_REQUEST', 'A valid nonce is required.');
  if (!serviceAvailable(deps)) return unavailable();
  const pending = await deps.youtubeStore.takePendingConnection(await sha256Hex(nonce));
  if (!pending) return fail('INVALID_REQUEST', INVALID_COMPLETION);
  if (pending.account_id !== userId || pending.expired) {
    deps.log?.('youtube-connect.complete_refused', { reason: pending.expired ? 'expired' : 'account_mismatch' });
    await revokeSealed(deps, pending);
    return fail('INVALID_REQUEST', INVALID_COMPLETION);
  }
  const previous = await deps.youtubeStore.getConnection(userId);
  await deps.youtubeStore.saveConnection({
    accountId: userId,
    channelId: pending.channel_id,
    channelTitle: pending.channel_title,
    ciphertext: pending.refresh_token_ciphertext,
    iv: pending.refresh_token_iv,
    scopes: pending.scopes,
    liveReady: pending.live_ready,
    embedReady: pending.embed_ready,
    liveBlocked: pending.live_blocked,
  });
  // A different channel means a different Google grant: give the replaced one
  // back. The same channel shares the new grant, so revoking would kill it.
  if (previous && previous.channel_id !== pending.channel_id) {
    await revokeSealed(deps, previous);
    deps.oauth.forget(connectionCacheKey(previous));
  }
  return answer(deps, await deps.youtubeStore.getConnection(userId));
}

/**
 * Ends the connection's active streams before its token is revoked: at YouTube
 * when possible, otherwise locally (nobody could manage them afterwards).
 */
async function endConnectionStreams(deps, row, userId, at) {
  if (!deps.streamStore) return;
  const streams = await deps.streamStore.listActiveStreamsForConnection(row.id);
  for (const stream of streams) {
    try {
      await endStream({ store: deps.streamStore, youtube: deps.youtube ?? null, log: deps.log }, stream, { reason: 'USER', at, endedBy: userId });
    } catch {
      const iso = at.toISOString();
      await deps.streamStore.updateStream(stream.id, {
        status: 'ENDED', ended_at: iso, updated_at: iso, end_reason: 'USER', ended_by: userId,
        ...(stream.started_at && stream.youtube_video_id ? { replay_url: youtubeWatchUrl(stream.youtube_video_id) } : {}),
      }, { statuses: ['CREATED', 'LIVE', 'RECONNECTING'] }).catch(() => undefined);
      deps.log?.('youtube-connect.stream_end_local', { streamId: stream.id });
    }
  }
}

/** Best-effort revoke of a stored (encrypted) refresh token; never throws or logs the token. */
async function revokeSealed(deps, row) {
  try {
    const refreshToken = await deps.cipher.decrypt({ ciphertext: row.refresh_token_ciphertext, iv: row.refresh_token_iv }, row.account_id);
    if (!(await deps.oauth.revoke(refreshToken))) deps.log?.('youtube-connect.revoke_refused', {});
  } catch (error) {
    deps.log?.('youtube-connect.revoke_failed', { reason: error instanceof YouTubeApiError ? error.reason : 'backend' });
  }
}

async function disconnect(deps, userId, at) {
  const row = await deps.youtubeStore.getConnection(userId);
  if (row) await endConnectionStreams(deps, row, userId, at);
  if (row && deps.oauth && deps.cipher) {
    // The row is deleted regardless (policy: delete on disconnect).
    await revokeSealed(deps, row);
    deps.oauth.forget(connectionCacheKey(row));
  } else if (row) {
    deps.log?.('youtube-connect.revoke_skipped', { reason: 'unconfigured' });
  }
  if (row) await deps.youtubeStore.deleteConnection(userId);
  return answer(deps, null);
}
