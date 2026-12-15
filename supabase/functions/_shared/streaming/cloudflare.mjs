import { RECORDING_RETENTION_DAYS, STREAM_LIMITS } from './constants.mjs';

// Cloudflare Stream adapter. The only module that knows the provider's API.
// Docs: developers.cloudflare.com/stream/stream-live/start-stream-live/ and
// developers.cloudflare.com/stream/stream-live/watch-live-stream/.
// Never log request bodies, responses or the API token: responses carry ingest keys.

const API_BASE = 'https://api.cloudflare.com/client/v4';
export const PROVIDER_UID_PATTERN = /^[A-Za-z0-9]{8,64}$/;
const CUSTOMER_CODE_PATTERN = /^[A-Za-z0-9]{1,64}$/;

export class ProviderError extends Error {
  constructor(status) {
    super(`Cloudflare Stream request failed (${status})`);
    this.name = 'ProviderError';
    this.status = status;
  }
}

/** Reads the Edge Function secrets. Returns null when any is missing or malformed. */
export function readCloudflareConfig(getEnv) {
  const accountId = getEnv('CLOUDFLARE_ACCOUNT_ID')?.trim();
  const apiToken = getEnv('CLOUDFLARE_STREAM_API_TOKEN')?.trim();
  const customerCode = getEnv('CLOUDFLARE_STREAM_CUSTOMER_CODE')?.trim().replace(/^customer-/, '');
  if (!accountId || !apiToken || !customerCode || !CUSTOMER_CODE_PATTERN.test(customerCode)) return null;
  return { accountId, apiToken, customerCode };
}

/**
 * Live input settings; also re-sent on update so a PUT cannot reset them.
 * recording.requireSignedURLs makes both the live playback (by input id) and
 * its recordings need a signed token (developers.cloudflare.com/stream/
 * stream-live/watch-live-stream/ and the live_inputs API reference). It
 * defaults to true when a caller does not say, so a mistake fails closed.
 */
function liveInputSettings({ streamId, matchId, sport, requireSignedURLs }, enabled) {
  // Cricket keeps its original meta; other sports name theirs (sportstage-badminton-match-<id>).
  const meta = !sport || sport === 'CRICKET'
    ? { name: `sportstage-match-${matchId}`, sportstageStreamId: streamId, sportstageMatchId: matchId }
    : { name: `sportstage-${sport.toLowerCase()}-match-${matchId}`, sportstageStreamId: streamId, sportstageMatchId: matchId, sportstageSport: sport };
  return {
    meta,
    recording: {
      mode: 'automatic',
      timeoutSeconds: STREAM_LIMITS.reconnectGraceSeconds,
      requireSignedURLs: requireSignedURLs !== false,
    },
    preferLowLatency: true,
    deleteRecordingAfterDays: RECORDING_RETENTION_DAYS,
    enabled,
  };
}

export function createCloudflareStream({ accountId, apiToken, customerCode, fetcher = fetch, timeoutMs = 10_000 }) {
  async function call(method, path, body, { emptyOk = false } = {}) {
    let response;
    try {
      response = await fetcher(`${API_BASE}/accounts/${encodeURIComponent(accountId)}/stream${path}`, {
        method,
        headers: { Authorization: `Bearer ${apiToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ProviderError(0);
    }
    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (!response.ok) throw new ProviderError(response.status);
    if (emptyOk && payload === null) return null;
    if (!payload || payload.success !== true) throw new ProviderError(response.status);
    return payload.result;
  }

  const inputPath = uid => {
    if (!PROVIDER_UID_PATTERN.test(uid)) throw new ProviderError(400);
    return `/live_inputs/${uid}`;
  };

  return {
    /** HLS manifest for a live input uid, a recording (video) uid, or a signed token in their place. */
    playbackUrl(uid) {
      return `https://customer-${customerCode}.cloudflarestream.com/${uid}/manifest/video.m3u8`;
    },

    /** POST /stream/live_inputs. Recording on, low latency preferred. */
    async createLiveInput(ids) {
      const result = await call('POST', '/live_inputs', liveInputSettings(ids, true));
      if (typeof result?.uid !== 'string' || !PROVIDER_UID_PATTERN.test(result.uid)) throw new ProviderError(502);
      return { uid: result.uid };
    },

    /** GET /stream/live_inputs/{uid} -> RTMPS ingest. Return value is secret. */
    async getIngest(uid) {
      const result = await call('GET', inputPath(uid));
      const url = result?.rtmps?.url;
      const streamKey = result?.rtmps?.streamKey;
      if (typeof url !== 'string' || !url.startsWith('rtmps://') || typeof streamKey !== 'string' || !streamKey) {
        throw new ProviderError(502);
      }
      return { rtmpsUrl: url, streamKey };
    },

    /** PUT /stream/live_inputs/{uid} { enabled: false }: rejects and ends broadcasts. */
    async disableLiveInput(uid, ids) {
      await call('PUT', inputPath(uid), liveInputSettings(ids, false));
    },

    /** DELETE /stream/live_inputs/{uid}. Used only to clean up a lost provisioning race. */
    async deleteLiveInput(uid) {
      await call('DELETE', inputPath(uid), undefined, { emptyOk: true });
    },
  };
}
