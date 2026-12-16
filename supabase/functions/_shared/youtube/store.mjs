import { StoreError } from '../streaming/store.mjs';

/**
 * YouTube connections and OAuth states, through the service-role RPCs of
 * 20261217090000_youtube_streaming.sql (app_private is not exposed over the
 * Data API). `client` is the service-role supabase-js client.
 */
export function createYouTubeStore(client) {
  async function rpc(operation, name, args) {
    const { data, error } = await client.rpc(name, args);
    if (error) throw new StoreError(operation);
    return data ?? null;
  }
  const first = rows => (Array.isArray(rows) ? rows[0] ?? null : rows);

  return {
    /** Stores a hashed one-time state; returns its expiry (ISO). */
    createOAuthState: ({ stateHash, accountId, codeVerifier, returnTo }) => rpc('oauth state', 'youtube_create_oauth_state', {
      p_account_id: accountId, p_state_hash: stateHash, p_code_verifier: codeVerifier, p_return_to: returnTo,
    }),

    /** { account_id, code_verifier, return_to } once; null when unknown, expired or already used. */
    consumeOAuthState: async stateHash => first(await rpc('oauth state consume', 'youtube_consume_oauth_state', { p_state_hash: stateHash })),

    getConnection: async accountId => first(await rpc('connection read', 'youtube_get_connection', { p_account_id: accountId })),

    getConnectionById: async connectionId => first(await rpc('connection read', 'youtube_get_connection', { p_connection_id: connectionId })),

    saveConnection: ({ accountId, channelId, channelTitle, ciphertext, iv, scopes, liveReady, embedReady, liveBlocked }) =>
      rpc('connection save', 'youtube_save_connection', {
        p_account_id: accountId, p_channel_id: channelId, p_channel_title: channelTitle, p_ciphertext: ciphertext, p_iv: iv,
        p_scopes: scopes, p_live_ready: liveReady, p_embed_ready: embedReady, p_live_blocked: liveBlocked,
      }),

    /** Patch keys: live_ready, embed_ready, live_blocked, status. Missing keys keep their value. */
    async updateConnection(connectionId, patch) {
      await rpc('connection update', 'youtube_update_connection', {
        p_connection_id: connectionId,
        p_live_ready: patch.live_ready ?? null,
        p_embed_ready: patch.embed_ready ?? null,
        p_live_blocked: patch.live_blocked ?? null,
        p_status: patch.status ?? null,
      });
    },

    /** Callback: parks a connection until youtube-connect `complete`; returns its expiry. */
    savePendingConnection: ({ accountId, nonceHash, channelId, channelTitle, ciphertext, iv, scopes, liveReady, embedReady, liveBlocked }) =>
      rpc('pending save', 'youtube_save_pending_connection', {
        p_account_id: accountId, p_nonce_hash: nonceHash, p_channel_id: channelId, p_channel_title: channelTitle, p_ciphertext: ciphertext,
        p_iv: iv, p_scopes: scopes, p_live_ready: liveReady, p_embed_ready: embedReady, p_live_blocked: liveBlocked,
      }),

    /** Removes and returns the pending connection for a nonce, once (with `expired`), or null. */
    takePendingConnection: async nonceHash => first(await rpc('pending take', 'youtube_take_pending_connection', { p_nonce_hash: nonceHash })),

    /** The account or its channel is recorded as blocked by YouTube (survives disconnect). */
    isBlocked: async accountId => (await rpc('block read', 'youtube_is_blocked', { p_account_id: accountId })) === true,

    /** 'ok' | 'too_soon' | 'daily_limit' | 'missing'. */
    claimReadinessCheck: connectionId => rpc('check claim', 'youtube_claim_readiness_check', { p_connection_id: connectionId }),

    deleteConnection: async accountId => (await rpc('connection delete', 'youtube_delete_connection', { p_account_id: accountId })) === true,
  };
}

/** A connection row as the app sees it (contract YouTubeConnection). Never tokens or scopes. */
export function toYouTubeConnection(row) {
  if (!row) return { status: 'NOT_CONNECTED' };
  return {
    status: row.status === 'NEEDS_RECONNECT' ? 'NEEDS_RECONNECT' : 'CONNECTED',
    channelId: row.channel_id,
    ...(row.channel_title ? { channelTitle: row.channel_title } : {}),
    liveReady: row.live_ready === true,
    embedReady: row.embed_ready === true,
    liveBlocked: row.live_blocked === true,
    ...(row.connected_at ? { connectedAt: new Date(row.connected_at).toISOString() } : {}),
  };
}
