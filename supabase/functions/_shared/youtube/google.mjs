import {
  ACCESS_TOKEN_MARGIN_SECONDS, GOOGLE_AUTHORIZE_URL, GOOGLE_REVOKE_URL, GOOGLE_TOKEN_URL, YOUTUBE_API_BASE, YOUTUBE_OAUTH_SCOPES,
  YOUTUBE_QUOTA_UNITS,
} from './constants.mjs';
import { YouTubeApiError } from './errors.mjs';

// Google OAuth 2.0 (web-server flow) and the YouTube Live Streaming API.
// The only modules that talk to Google. Never log request bodies, responses,
// tokens or stream keys: log only call kinds, statuses and Google's reasons.
// Docs: developers.google.com/identity/protocols/oauth2/web-server and
// developers.google.com/youtube/v3/live/docs.

async function send(fetcher, url, init, timeoutMs, call) {
  let response;
  try {
    response = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new YouTubeApiError(0, 'network', call);
  }
  let payload = null;
  try {
    const text = await response.text();
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  return { response, payload };
}

/** Google's reason: Data API errors[0].reason, else the OAuth `error`, else the status text. */
function reasonOf(payload) {
  const apiReason = payload?.error?.errors?.[0]?.reason;
  if (typeof apiReason === 'string') return apiReason;
  if (typeof payload?.error === 'string') return payload.error;
  if (typeof payload?.error?.status === 'string') return payload.error.status;
  return 'unknown';
}

/**
 * OAuth client. Access tokens are cached in this isolate's memory only (keyed
 * by the caller: 'fallback' or a connection), never stored.
 */
export function createGoogleOAuth({ clientId, clientSecret, redirectUri, fetcher = fetch, timeoutMs = 10_000, clock = () => Date.now() }) {
  const cache = new Map();

  async function token(form, call) {
    const { response, payload } = await send(fetcher, GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...form }).toString(),
    }, timeoutMs, call);
    if (!response.ok || typeof payload?.access_token !== 'string') throw new YouTubeApiError(response.status, reasonOf(payload), call);
    return payload;
  }

  return {
    /** Consent screen URL. Offline access and forced consent so Google always returns a refresh token. */
    consentUrl({ state, codeChallenge }) {
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: YOUTUBE_OAUTH_SCOPES.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        state,
        ...(codeChallenge ? { code_challenge: codeChallenge, code_challenge_method: 'S256' } : {}),
      });
      return `${GOOGLE_AUTHORIZE_URL}?${params}`;
    },

    /** Authorization code -> tokens and the scopes the user actually granted. */
    async exchangeCode(code, codeVerifier) {
      const payload = await token({
        grant_type: 'authorization_code', code, redirect_uri: redirectUri, ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      }, 'oauth.code');
      return {
        accessToken: payload.access_token,
        refreshToken: typeof payload.refresh_token === 'string' && payload.refresh_token ? payload.refresh_token : null,
        scopes: typeof payload.scope === 'string' ? payload.scope.split(/\s+/).filter(Boolean) : [],
      };
    },

    /** A valid access token for the refresh token; cached until shortly before it expires. */
    async accessToken(cacheKey, refreshToken) {
      const cached = cache.get(cacheKey);
      if (cached && cached.expiresAt > clock()) return cached.accessToken;
      const payload = await token({ grant_type: 'refresh_token', refresh_token: refreshToken }, 'oauth.refresh');
      const lifetime = Number(payload.expires_in) > 0 ? Number(payload.expires_in) : 3600;
      cache.set(cacheKey, { accessToken: payload.access_token, expiresAt: clock() + (lifetime - ACCESS_TOKEN_MARGIN_SECONDS) * 1000 });
      return payload.access_token;
    },

    forget(cacheKey) {
      cache.delete(cacheKey);
    },

    /** Revokes the grant (refresh or access token). True when Google confirmed or the token was already invalid. */
    async revoke(tokenValue) {
      const { response, payload } = await send(fetcher, GOOGLE_REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tokenValue }).toString(),
      }, timeoutMs, 'oauth.revoke');
      return response.ok || reasonOf(payload) === 'invalid_token';
    },
  };
}

/**
 * YouTube Data API v3 client for the live calls SportStage makes. Logs quota units per call kind.
 * @param {{ fetcher?: typeof fetch, timeoutMs?: number, log?: (event: string, fields: Record<string, unknown>) => void }} [options]
 */
export function createYouTubeApi({ fetcher = fetch, timeoutMs = 10_000, log } = {}) {
  async function call(kind, accessToken, method, path, params, body) {
    log?.('youtube.quota', { call: kind, units: YOUTUBE_QUOTA_UNITS[kind] ?? 1 });
    const url = `${YOUTUBE_API_BASE}${path}?${new URLSearchParams(params)}`;
    const { response, payload } = await send(fetcher, url, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, timeoutMs, kind);
    if (!response.ok) throw new YouTubeApiError(response.status, reasonOf(payload), kind);
    return payload;
  }

  const requireId = (payload, kind) => {
    if (typeof payload?.id !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(payload.id)) throw new YouTubeApiError(502, 'badResponse', kind);
    return payload.id;
  };

  return {
    /** channels.list(mine=true): the authorised channel, or null when the account has none. */
    async channelsMine(accessToken) {
      const payload = await call('channels.list', accessToken, 'GET', '/channels', { part: 'snippet', mine: 'true', maxResults: '1' });
      const channel = payload?.items?.[0];
      if (!channel || typeof channel.id !== 'string') return null;
      return { id: channel.id, title: typeof channel.snippet?.title === 'string' ? channel.snippet.title.slice(0, 200) : null };
    },

    /** liveBroadcasts.insert. */
    async insertBroadcast(accessToken, { title, description, scheduledStartTime, privacyStatus, madeForKids, latency, enableEmbed = true }) {
      const payload = await call('liveBroadcasts.insert', accessToken, 'POST', '/liveBroadcasts', { part: 'snippet,status,contentDetails' }, {
        snippet: { title, description, scheduledStartTime },
        status: { privacyStatus, selfDeclaredMadeForKids: madeForKids },
        contentDetails: {
          enableEmbed,
          enableDvr: true,
          recordFromStart: true,
          enableAutoStart: true,
          enableAutoStop: false,
          latencyPreference: latency,
          // Straight to live (no testing state); auto start goes live when ingest arrives.
          monitorStream: { enableMonitorStream: false },
        },
      });
      return { id: requireId(payload, 'liveBroadcasts.insert') };
    },

    /** liveStreams.insert: one RTMP(S) key per match, variable resolution and frame rate. */
    async insertStream(accessToken, { title }) {
      const payload = await call('liveStreams.insert', accessToken, 'POST', '/liveStreams', { part: 'snippet,cdn,contentDetails' }, {
        snippet: { title },
        cdn: { ingestionType: 'rtmp', resolution: 'variable', frameRate: 'variable' },
        contentDetails: { isReusable: false },
      });
      return { id: requireId(payload, 'liveStreams.insert') };
    },

    async bind(accessToken, broadcastId, streamId) {
      await call('liveBroadcasts.bind', accessToken, 'POST', '/liveBroadcasts/bind', { id: broadcastId, streamId, part: 'id,contentDetails' });
    },

    async transition(accessToken, broadcastId, broadcastStatus) {
      await call('liveBroadcasts.transition', accessToken, 'POST', '/liveBroadcasts/transition', { id: broadcastId, broadcastStatus, part: 'status' });
    },

    async deleteBroadcast(accessToken, broadcastId) {
      await call('liveBroadcasts.delete', accessToken, 'DELETE', '/liveBroadcasts', { id: broadcastId });
    },

    async deleteStream(accessToken, streamId) {
      await call('liveStreams.delete', accessToken, 'DELETE', '/liveStreams', { id: streamId });
    },

    /** liveBroadcasts.list by id (at most 50): lifecycle status and actual start/end times. Missing ids are absent. */
    async listBroadcasts(accessToken, ids) {
      const payload = await call('liveBroadcasts.list', accessToken, 'GET', '/liveBroadcasts',
        { part: 'id,snippet,status', id: ids.join(','), maxResults: String(Math.min(ids.length, 50)) });
      return (payload?.items ?? []).filter(item => typeof item?.id === 'string').map(item => ({
        id: item.id,
        lifeCycleStatus: typeof item.status?.lifeCycleStatus === 'string' ? item.status.lifeCycleStatus : 'unknown',
        actualStartTime: typeof item.snippet?.actualStartTime === 'string' ? item.snippet.actualStartTime : null,
        actualEndTime: typeof item.snippet?.actualEndTime === 'string' ? item.snippet.actualEndTime : null,
      }));
    },

    /** liveStreams.list(part=cdn): RTMPS ingestion address and stream key. Return value is secret. */
    async getStreamIngest(accessToken, streamId) {
      const payload = await call('liveStreams.list', accessToken, 'GET', '/liveStreams', { part: 'cdn', id: streamId });
      const info = payload?.items?.[0]?.cdn?.ingestionInfo;
      const rtmpsUrl = info?.rtmpsIngestionAddress;
      const streamKey = info?.streamName;
      if (typeof rtmpsUrl !== 'string' || !rtmpsUrl.startsWith('rtmps://') || typeof streamKey !== 'string' || !streamKey) {
        throw new YouTubeApiError(payload?.items?.length ? 502 : 404, payload?.items?.length ? 'badResponse' : 'liveStreamNotFound', 'liveStreams.list');
      }
      return { rtmpsUrl, streamKey };
    },
  };
}
