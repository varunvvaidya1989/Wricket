// Deno-only wiring for the stream-* Edge Functions. Handlers stay pure; this
// module reads secrets and builds the real clients. Not imported by tests.
// eslint-disable-next-line import/no-unresolved
import { createClient } from 'npm:@supabase/supabase-js@2.109.0';
import { createCloudflareStream, readCloudflareConfig } from './cloudflare.mjs';
import { createPlaybackSigner, readSigningConfig } from './signing.mjs';
import { createStreamStore, createUserAuth } from './store.mjs';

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
  if (!url || !serviceKey || !publicKey) return { store: null, auth: null };
  const service = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: boundedFetch },
  });
  return {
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

export function createRuntimeDeps() {
  return { ...createSupabaseDeps(), cloudflare: createCloudflareDeps(), log: (event, fields) => console.warn(event, JSON.stringify(fields)) };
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
