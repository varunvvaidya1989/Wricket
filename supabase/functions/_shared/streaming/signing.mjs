// Self-signed Cloudflare Stream playback tokens (no Cloudflare call per viewer).
// developers.cloudflare.com/stream/viewing-videos/securing-your-stream/
// ("Option 3: Using a signing key to create signed tokens"):
// - Create a key once: POST /accounts/{account}/stream/keys -> { id, pem, jwk };
//   `jwk` is base64-encoded JSON of the RSA private key.
// - Token: RS256 JWT, header { alg: 'RS256', kid }, payload { sub, kid, exp }
//   where sub is the video uid (or live input uid) and exp is at most 24 h ahead.
// - Use the token in place of the uid: customer-<CODE>.cloudflarestream.com/<TOKEN>/manifest/video.m3u8
// Never log the key or tokens.

const KEY_ID_PATTERN = /^[A-Za-z0-9]{8,64}$/;
/** Cloudflare rejects tokens more than 24 hours ahead. */
export const MAX_TOKEN_SECONDS = 24 * 60 * 60;

/** Reads the signing secrets. Accepts the API's base64 `jwk` value or raw JWK JSON. Null when missing or malformed. */
export function readSigningConfig(getEnv) {
  const keyId = getEnv('CLOUDFLARE_STREAM_SIGNING_KEY_ID')?.trim();
  const raw = getEnv('CLOUDFLARE_STREAM_SIGNING_JWK')?.trim();
  if (!keyId || !KEY_ID_PATTERN.test(keyId) || !raw) return null;
  let jwk;
  try {
    jwk = JSON.parse(raw.startsWith('{') ? raw : atob(raw));
  } catch {
    return null;
  }
  if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'RSA'
    || !['n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi'].every(field => typeof jwk[field] === 'string')) {
    return null;
  }
  return { keyId, jwk };
}

const encoder = new TextEncoder();

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

const encodeJson = value => base64Url(encoder.encode(JSON.stringify(value)));

export function createPlaybackSigner({ keyId, jwk }) {
  let keyPromise = null;
  const privateKey = () => {
    keyPromise ??= crypto.subtle.importKey(
      'jwk',
      // Only the RSA fields: alg/use/key_ops from the export must not narrow the import.
      { kty: 'RSA', n: jwk.n, e: jwk.e, d: jwk.d, p: jwk.p, q: jwk.q, dp: jwk.dp, dq: jwk.dq, qi: jwk.qi, ext: false },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    ).catch(error => { keyPromise = null; throw error; });
    return keyPromise;
  };
  return {
    /** Signed token for a video or live input uid, valid until expiresAtSeconds (unix). */
    async sign(sub, expiresAtSeconds, nowSeconds) {
      if (expiresAtSeconds - nowSeconds > MAX_TOKEN_SECONDS) throw new Error('Token lifetime too long');
      const unsigned = `${encodeJson({ alg: 'RS256', kid: keyId })}.${encodeJson({ sub, kid: keyId, exp: expiresAtSeconds })}`;
      const signature = await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, await privateKey(), encoder.encode(unsigned));
      return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
    },
  };
}
