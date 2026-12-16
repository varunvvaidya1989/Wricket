import {
  YOUTUBE_ALREADY_COMPLETE_REASONS, YOUTUBE_FALLBACK_CHANNEL_TITLE, YOUTUBE_FALLBACK_MAX_CONCURRENT, YOUTUBE_LIST_BATCH, YOUTUBE_RECONNECT_REASON,
} from './constants.mjs';
import { YouTubeApiError, hasReason } from './errors.mjs';

const FALLBACK_CACHE_KEY = 'fallback';

/** In-memory access-token cache key of a connection; changes whenever its refresh token does. */
export function connectionCacheKey(connection) {
  return `connection:${connection.id}:${String(connection.refresh_token_ciphertext).slice(0, 24)}`;
}

/** Channel of a match_streams row: { kind, connectionId }. */
export function channelOf(row) {
  return { kind: row.youtube_channel_kind === 'ORGANISER' ? 'ORGANISER' : 'SPORTSTAGE', connectionId: row.youtube_connection_id ?? null };
}

/**
 * YouTube Live for the stream-* functions (the YouTubeLive interface in
 * types.d.mts). Resolves a channel to an access token (organiser connection:
 * decrypted refresh token; SportStage: the fallback secret), then drives the
 * broadcast lifecycle. A refused organiser token marks the connection
 * NEEDS_RECONNECT.
 */
export function createYouTubeLive({ config, oauth, api, store, cipher, log }) {
  async function accessToken(channel) {
    if (channel.kind === 'SPORTSTAGE') {
      if (!config.fallbackRefreshToken) throw new YouTubeApiError(503, 'fallbackUnavailable', 'oauth.refresh');
      try {
        return await oauth.accessToken(FALLBACK_CACHE_KEY, config.fallbackRefreshToken);
      } catch (error) {
        if (hasReason(error, YOUTUBE_RECONNECT_REASON)) log?.('youtube.fallback.token_refused', { reason: error.reason });
        throw error;
      }
    }
    const connection = channel.connectionId ? await store.getConnectionById(channel.connectionId) : null;
    if (!connection) throw new YouTubeApiError(404, 'connectionMissing', 'oauth.refresh');
    if (connection.status === 'NEEDS_RECONNECT') throw new YouTubeApiError(401, YOUTUBE_RECONNECT_REASON, 'oauth.refresh');
    let refreshToken;
    try {
      refreshToken = await cipher.decrypt({ ciphertext: connection.refresh_token_ciphertext, iv: connection.refresh_token_iv }, connection.account_id);
    } catch {
      // Key rotated or row corrupt: the organiser must reconnect.
      throw new YouTubeApiError(500, 'tokenUnreadable', 'oauth.refresh');
    }
    try {
      return await oauth.accessToken(connectionCacheKey(connection), refreshToken);
    } catch (error) {
      if (hasReason(error, YOUTUBE_RECONNECT_REASON)) {
        await store.updateConnection(connection.id, { status: 'NEEDS_RECONNECT' }).catch(() => undefined);
      }
      throw error;
    }
  }

  return {
    /** The server switch (YOUTUBE_ENABLED): off, stream-create refuses YouTube. */
    enabled: config.enabled !== false,

    fallback: Object.freeze({
      enabled: Boolean(config.fallbackEnabled && config.fallbackRefreshToken),
      maxConcurrent: YOUTUBE_FALLBACK_MAX_CONCURRENT,
      channelTitle: YOUTUBE_FALLBACK_CHANNEL_TITLE,
    }),

    getConnection: accountId => store.getConnection(accountId),

    isBlocked: accountId => store.isBlocked(accountId),

    markConnection: (connectionId, patch) => store.updateConnection(connectionId, patch),

    /** Public broadcast + one-off RTMP stream, bound. Cleans up its own pieces when a later step fails. */
    async createLive(channel, { title, description, madeForKids, latency, scheduledStartTime }) {
      const token = await accessToken(channel);
      const broadcast = await api.insertBroadcast(token, {
        title, description, scheduledStartTime, privacyStatus: 'public', madeForKids, latency, enableEmbed: true,
      });
      let stream = null;
      try {
        stream = await api.insertStream(token, { title });
        await api.bind(token, broadcast.id, stream.id);
      } catch (error) {
        await api.deleteBroadcast(token, broadcast.id).catch(() => undefined);
        if (stream) await api.deleteStream(token, stream.id).catch(() => undefined);
        throw error;
      }
      return { videoId: broadcast.id, streamId: stream.id };
    },

    /** Best-effort removal of a broadcast that never went live (lost provisioning race). */
    async deleteLive(channel, { videoId, streamId }) {
      const token = await accessToken(channel);
      await api.deleteBroadcast(token, videoId).catch(() => undefined);
      if (streamId) await api.deleteStream(token, streamId).catch(() => undefined);
    },

    async getIngest(channel, streamId) {
      return api.getStreamIngest(await accessToken(channel), streamId);
    },

    /**
     * Ends the broadcast: transition to complete (already complete is fine).
     * When YouTube refuses the transition, the broadcast's lifecycle decides:
     * created/ready (never went live) -> deleted, so no empty scheduled
     * broadcasts pile up; complete -> already complete; revoked or gone ->
     * missing; testing/live -> one more transition; anything else (e.g.
     * liveStarting) is rethrown so the caller retries later. A broadcast that
     * has been live is never deleted.
     */
    async endBroadcast(channel, videoId) {
      const token = await accessToken(channel);
      try {
        await api.transition(token, videoId, 'complete');
        return 'completed';
      } catch (error) {
        if (hasReason(error, YOUTUBE_ALREADY_COMPLETE_REASONS)) return 'already-complete';
        if (hasReason(error, 'liveBroadcastNotFound')) return 'missing';
        if (!hasReason(error, 'invalidTransition')) throw error;
        const [state] = await api.listBroadcasts(token, [videoId]);
        if (!state || state.lifeCycleStatus === 'revoked') return 'missing';
        if (state.lifeCycleStatus === 'complete') return 'already-complete';
        if (state.lifeCycleStatus === 'live' || state.lifeCycleStatus === 'testing') {
          await api.transition(token, videoId, 'complete');
          return 'completed';
        }
        if (state.lifeCycleStatus !== 'created' && state.lifeCycleStatus !== 'ready') throw error;
      }
      try {
        await api.deleteBroadcast(token, videoId);
        return 'deleted';
      } catch (error) {
        if (hasReason(error, 'liveBroadcastNotFound')) return 'missing';
        throw error;
      }
    },

    /** Lifecycle of the channel's broadcasts, in batches of 50 ids per call. */
    async listBroadcasts(channel, videoIds) {
      const token = await accessToken(channel);
      /** @type {Record<string, any>} */
      const found = {};
      for (let index = 0; index < videoIds.length; index += YOUTUBE_LIST_BATCH) {
        for (const item of await api.listBroadcasts(token, videoIds.slice(index, index + YOUTUBE_LIST_BATCH))) found[item.id] = item;
      }
      return found;
    },
  };
}
