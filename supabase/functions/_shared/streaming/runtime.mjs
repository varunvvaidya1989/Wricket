// Deno-only wiring for the stream-* Edge Functions. Handlers stay pure; this
// module reads secrets and builds the real clients. Not imported by tests.
// eslint-disable-next-line import/no-unresolved
import { createClient } from 'npm:@supabase/supabase-js@2.109.0';
import { createCloudflareStream, readCloudflareConfig } from './cloudflare.mjs';
import { createPlaybackSigner, readSigningConfig } from './signing.mjs';
import { createStreamStore, createUserAuth } from './store.mjs';
import { readYouTubeConfig } from '../youtube/config.mjs';
import { createTokenCipher } from '../youtube/crypto.mjs';
import { createGoogleOAuth, createYouTubeApi } from '../youtube/google.mjs';
import { createYouTubeLive } from '../youtube/live.mjs';
import { createYouTubeStore } from '../youtube/store.mjs';

const getEnv = name => globalThis.Deno.env.get(name) ?? undefined;

function parseKeys(name) {
  try { return JSON.parse(getEnv(name) ?? '{}'); } catch { return {}; }
}

const boundedFetch = (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });

/** Supabase clients, or nulls when the platform secrets are unavailable. */
export function createSupabaseDeps() {
  const url = getEnv('SUPABASE_URL');
  const serviceKey = parseKeys('SUPABASE_SECRET_KEYS').default ?? getEnv('SUPABASE_SERVICE_ROLE_KEY');
  const publicKey = parseKeys('SUPABASE_PUBLISHABLE_KEYS').default ?? getEnv('SUPABASE_ANON_KEY');
  if (!url || !serviceKey || !publicKey) return { store: null, auth: null, service: null };
  const service = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: boundedFetch },
  });
  return {
    service,
    store: createStreamStore(service),
    auth: createUserAuth({
      url,
      publicKey,
      createClient: (clientUrl, key, options) => createClient(clientUrl, key, { ...options, global: { ...options.global, fetch: boundedFetch } }),
    }),
  };
}

export function createCloudflareDeps() {
  const config = readCloudflareConfig(getEnv);
  return config ? createCloudflareStream(config) : null;
}

const log = (event, fields) => console.warn(event, JSON.stringify(fields));

/**
 * YouTube pieces from the YOUTUBE_* secrets (see _shared/youtube/config.mjs).
 * `youtube` (the stream functions' YouTubeLive) is null when the secrets are
 * missing; `config.enabled` is the YOUTUBE_ENABLED switch. Built once per
 * isolate so access tokens stay cached in memory between requests.
 */
export function createYouTubeDeps(service) {
  const config = readYouTubeConfig(getEnv);
  const youtubeStore = service ? createYouTubeStore(service) : null;
  if (!config || !youtubeStore) return { youtube: null, youtubeConfig: config, youtubeStore, oauth: null, api: null, cipher: null };
  const oauth = createGoogleOAuth({ clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri });
  const api = createYouTubeApi({ log });
  const cipher = createTokenCipher(config.tokenKey);
  const youtube = createYouTubeLive({ config, oauth, api, store: youtubeStore, cipher, log });
  return { youtube, youtubeConfig: config, youtubeStore, oauth, api, cipher };
}

export function createRuntimeDeps() {
  const { service, ...supabase } = createSupabaseDeps();
  return { ...supabase, cloudflare: createCloudflareDeps(), youtube: createYouTubeDeps(service).youtube, log };
}

/** youtube-connect and youtube-oauth-callback: user auth plus every YouTube piece. */
export function createYouTubeRuntimeDeps() {
  const { service, auth, store } = createSupabaseDeps();
  return { auth, streamStore: store, ...createYouTubeDeps(service), log };
}

export function readWebhookSecrets() {
  return {
    streamWebhookSecret: getEnv('CLOUDFLARE_STREAM_WEBHOOK_SECRET') || null,
    notificationWebhookSecret: getEnv('CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET') || null,
  };
}

/** stream-playback signer from CLOUDFLARE_STREAM_SIGNING_KEY_ID / CLOUDFLARE_STREAM_SIGNING_JWK, or null. */
export function createSignerDeps() {
  const config = readSigningConfig(getEnv);
  return config ? createPlaybackSigner(config) : null;
}
