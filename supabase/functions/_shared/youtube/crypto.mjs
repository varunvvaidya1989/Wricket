// AES-256-GCM for the organisers' Google refresh tokens (secret YOUTUBE_TOKEN_KEY,
// 32 random bytes, base64). The database stores only ciphertext and IV; the
// account id is bound in as additional data, so a ciphertext copied to another
// account's row does not decrypt. Plus the random values and hashes the OAuth
// flow needs. Web Crypto only (Deno and Node 20+).

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function toBase64Url(bytes) {
  return toBase64(bytes).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function fromBase64(text) {
  const normal = String(text).trim().replace(/-/g, '+').replace(/_/g, '/');
  const padded = normal + '='.repeat((4 - (normal.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

/** The 32-byte key from YOUTUBE_TOKEN_KEY (base64 or base64url), or null when missing or malformed. */
export function parseTokenKey(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const bytes = fromBase64(value);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

/** Encrypts and decrypts refresh tokens with one key. Errors never include the plaintext. */
export function createTokenCipher(keyBytes) {
  const key = globalThis.crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return {
    async encrypt(plaintext, accountId) {
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const sealed = await globalThis.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(String(accountId)) }, await key, encoder.encode(plaintext));
      return { ciphertext: toBase64(new Uint8Array(sealed)), iv: toBase64(iv) };
    },
    async decrypt({ ciphertext, iv }, accountId) {
      try {
        const opened = await globalThis.crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: fromBase64(iv), additionalData: encoder.encode(String(accountId)) }, await key, fromBase64(ciphertext));
        return decoder.decode(opened);
      } catch {
        throw new Error('Stored YouTube token could not be decrypted');
      }
    },
  };
}

/** URL-safe random string of `bytes` random bytes (32 bytes -> 43 characters). */
export function randomToken(bytes = 32) {
  return toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(text) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** PKCE S256 code challenge for a verifier (RFC 7636). */
export async function pkceChallenge(verifier) {
  return toBase64Url(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
}
