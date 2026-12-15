import { describe, expect, it } from 'vitest';

import { MAX_TOKEN_SECONDS, createPlaybackSigner, readSigningConfig } from './signing.mjs';

const KEY_ID = '8f926b2b01f383510025a78a4dcbf6a';

async function keyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  // Shaped like Cloudflare's POST /stream/keys `jwk` (base64 of the JSON private JWK).
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.privateKey)), use: 'sig', kid: KEY_ID, alg: 'RS256' };
  return { publicKey: pair.publicKey, jwk, base64: btoa(JSON.stringify(jwk)) };
}

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

describe('Cloudflare playback signing', () => {
  it('reads the key from base64 or raw JWK JSON and rejects missing or malformed secrets', async () => {
    const { jwk, base64 } = await keyPair();
    const env = (overrides: Record<string, string | undefined>) => (name: string) =>
      ({ CLOUDFLARE_STREAM_SIGNING_KEY_ID: KEY_ID, CLOUDFLARE_STREAM_SIGNING_JWK: base64, ...overrides })[name];
    expect(readSigningConfig(env({}))).toMatchObject({ keyId: KEY_ID, jwk: { kty: 'RSA' } });
    expect(readSigningConfig(env({ CLOUDFLARE_STREAM_SIGNING_JWK: JSON.stringify(jwk) }))).toMatchObject({ keyId: KEY_ID });
    for (const overrides of [
      { CLOUDFLARE_STREAM_SIGNING_KEY_ID: undefined }, { CLOUDFLARE_STREAM_SIGNING_JWK: undefined },
      { CLOUDFLARE_STREAM_SIGNING_KEY_ID: 'bad id!' }, { CLOUDFLARE_STREAM_SIGNING_JWK: 'not base64 json' },
      { CLOUDFLARE_STREAM_SIGNING_JWK: btoa(JSON.stringify({ kty: 'RSA', n: 'x', e: 'AQAB' })) },
    ]) {
      expect(readSigningConfig(env(overrides))).toBeNull();
    }
  });

  it('signs an RS256 token with kid, sub and exp that verifies with the public key', async () => {
    const { publicKey, base64 } = await keyPair();
    const secrets: Record<string, string> = { CLOUDFLARE_STREAM_SIGNING_KEY_ID: KEY_ID, CLOUDFLARE_STREAM_SIGNING_JWK: base64 };
    const config = readSigningConfig((name: string) => secrets[name]);
    const signer = createPlaybackSigner(config!);
    const token = await signer.sign('f0e1d2c3b4a5968778695a4b3c2d1e0f', 1_000_000 + 240 * 60, 1_000_000);
    const [header, payload, signature] = token.split('.');
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(decode(header)).toEqual({ alg: 'RS256', kid: KEY_ID });
    expect(decode(payload)).toEqual({ sub: 'f0e1d2c3b4a5968778695a4b3c2d1e0f', kid: KEY_ID, exp: 1_000_000 + 240 * 60 });
    const valid = await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, publicKey,
      Buffer.from(signature, 'base64url'), new TextEncoder().encode(`${header}.${payload}`));
    expect(valid).toBe(true);
  });

  it('refuses lifetimes Cloudflare would reject (over 24 hours)', async () => {
    const { jwk } = await keyPair();
    const signer = createPlaybackSigner({ keyId: KEY_ID, jwk });
    await expect(signer.sign('abcdefgh', MAX_TOKEN_SECONDS + 2, 1)).rejects.toThrow(/too long/);
  });
});
