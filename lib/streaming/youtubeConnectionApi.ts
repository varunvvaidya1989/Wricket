import { getSupabaseClient } from '@/lib/supabase/client';

import { STREAM_FUNCTIONS, type StreamErrorCode, type YouTubeConnection } from './contract';
import { StreamApiError } from './streamApi';

/**
 * Client for the signed-in user's YouTube channel connection
 * (docs/streaming/youtube-streaming-requirements.md Y2/Y4).
 *
 * - youtube-connect `{ action: 'start' }` → `{ url }`: the Google consent URL.
 * - youtube-connect `status` / `refresh` / `disconnect` → YouTubeConnection.
 * - RPC get_my_youtube_connection() → the same shape (never tokens).
 *
 * Errors are StreamApiError, as in streamApi.ts.
 */

export type YouTubeConnectAction = 'start' | 'status' | 'refresh' | 'disconnect' | 'complete';

export const NOT_CONNECTED: YouTubeConnection = { status: 'NOT_CONNECTED' };

const STATUSES: readonly YouTubeConnection['status'][] = ['NOT_CONNECTED', 'CONNECTED', 'NEEDS_RECONNECT'];

function pick(row: Record<string, unknown>, camel: string, snake: string): unknown {
  return row[camel] !== undefined ? row[camel] : row[snake];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * Server answer (function body or RPC result) → YouTubeConnection. Accepts
 * camelCase or snake_case fields, a single row or a one-row array, and null
 * (no connection). Anything unrecognised reads as NOT_CONNECTED. Unknown
 * fields (and anything token-like) are dropped.
 */
export function mapYouTubeConnection(raw: unknown): YouTubeConnection {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || typeof value !== 'object') return NOT_CONNECTED;
  const row = value as Record<string, unknown>;
  // Server switches come with every answer, connected or not (function only; the RPC cannot see them).
  const availability: Pick<YouTubeConnection, 'serviceAvailable' | 'fallbackAvailable'> = {};
  const serviceAvailable = optionalBoolean(pick(row, 'serviceAvailable', 'service_available'));
  const fallbackAvailable = optionalBoolean(pick(row, 'fallbackAvailable', 'fallback_available'));
  if (serviceAvailable !== undefined) availability.serviceAvailable = serviceAvailable;
  if (fallbackAvailable !== undefined) availability.fallbackAvailable = fallbackAvailable;
  const status = pick(row, 'status', 'status');
  if (typeof status !== 'string' || !STATUSES.includes(status as YouTubeConnection['status'])) return { ...NOT_CONNECTED, ...availability };
  if (status === 'NOT_CONNECTED') return { ...NOT_CONNECTED, ...availability };
  const connection: YouTubeConnection = { status: status as YouTubeConnection['status'], ...availability };
  const channelId = optionalString(pick(row, 'channelId', 'channel_id'));
  const channelTitle = optionalString(pick(row, 'channelTitle', 'channel_title'));
  const liveReady = optionalBoolean(pick(row, 'liveReady', 'live_ready'));
  const embedReady = optionalBoolean(pick(row, 'embedReady', 'embed_ready'));
  const liveBlocked = optionalBoolean(pick(row, 'liveBlocked', 'live_blocked'));
  const connectedAt = optionalString(pick(row, 'connectedAt', 'connected_at'));
  if (channelId) connection.channelId = channelId;
  if (channelTitle) connection.channelTitle = channelTitle;
  if (liveReady !== undefined) connection.liveReady = liveReady;
  if (embedReady !== undefined) connection.embedReady = embedReady;
  if (liveBlocked !== undefined) connection.liveBlocked = liveBlocked;
  if (connectedAt) connection.connectedAt = connectedAt;
  return connection;
}

/**
 * Only Google's own HTTPS consent page may be opened from `start`: a
 * tampered or misconfigured answer must not send the user anywhere else.
 */
export function isGoogleConsentUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'accounts.google.com' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

async function invoke<T>(action: YouTubeConnectAction, extra: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await getSupabaseClient().functions.invoke(STREAM_FUNCTIONS.youtubeConnect, { body: { ...extra, action } });
  if (error) {
    // FunctionsHttpError keeps the response; read our { error, code } body when present.
    const context = (error as { context?: Response }).context;
    const payload = context && typeof context.json === 'function'
      ? await context.json().catch(() => undefined) as { error?: string; code?: StreamErrorCode } | undefined
      : undefined;
    throw new StreamApiError(payload?.error ?? 'YouTube is unavailable right now. Please try again.', payload?.code ?? 'UNKNOWN');
  }
  return data as T;
}

export const youtubeConnectionApi = {
  /** Google consent URL for connecting a channel. Open it in the system browser only. */
  async start(returnTo: 'native' | 'web' = 'native'): Promise<{ url: string }> {
    const data = await invoke<{ url?: unknown } | null>('start', { returnTo });
    if (!isGoogleConsentUrl(data?.url)) throw new StreamApiError('YouTube sign-in could not be started. Please try again.', 'UNKNOWN');
    return { url: data.url };
  },

  async status(): Promise<YouTubeConnection> {
    return mapYouTubeConnection(await invoke<unknown>('status'));
  },

  /** Runs YouTube's readiness check again (live enabled, embedding allowed, blocked). */
  async refresh(): Promise<YouTubeConnection> {
    return mapYouTubeConnection(await invoke<unknown>('refresh'));
  },

  /**
   * Claims the connection Google's callback saved as pending, with the return
   * link's one-time nonce. Only the account that started the sign-in can.
   */
  async complete(nonce: string): Promise<YouTubeConnection> {
    return mapYouTubeConnection(await invoke<unknown>('complete', { nonce }));
  },

  /** Revokes SportStage's access at Google and deletes the stored connection. */
  async disconnect(): Promise<YouTubeConnection> {
    return mapYouTubeConnection(await invoke<unknown>('disconnect'));
  },

  /** The signed-in user's connection from the database (no Edge Function round trip). */
  async getMine(): Promise<YouTubeConnection> {
    const { data, error } = await getSupabaseClient().rpc('get_my_youtube_connection');
    if (error) throw new StreamApiError('Your YouTube connection could not be loaded.', 'UNKNOWN');
    return mapYouTubeConnection(data);
  },
};
