// Cloudflare sends two kinds of webhook:
// 1. Stream webhooks (video/recording ready): `Webhook-Signature: time=<unix>,sig1=<hex>`,
//    sig1 = hex(HMAC-SHA256(secret, `${time}.${rawBody}`)).
//    developers.cloudflare.com/stream/manage-video-library/using-webhooks/
// 2. Notifications (live_input.connected/disconnected/errored): the configured secret
//    is sent verbatim in `cf-webhook-auth`.
//    developers.cloudflare.com/notifications/get-started/configure-webhooks/

const encoder = new TextEncoder();

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

export async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

async function sha256Hex(value) {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

/** @returns {'ok' | 'invalid' | 'stale'} */
export async function verifyStreamSignature({ header, rawBody, secret, nowSeconds, toleranceSeconds }) {
  if (typeof header !== 'string' || !secret) return 'invalid';
  const fields = new Map();
  for (const part of header.split(',')) {
    const separator = part.indexOf('=');
    if (separator > 0) fields.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  const time = fields.get('time');
  const signature = fields.get('sig1')?.toLowerCase();
  if (!time || !/^\d{1,12}$/.test(time) || !signature || !/^[0-9a-f]{64}$/.test(signature)) return 'invalid';
  const expected = await hmacSha256Hex(secret, `${time}.${rawBody}`);
  if (!constantTimeEqual(expected, signature)) return 'invalid';
  return Math.abs(nowSeconds - Number(time)) > toleranceSeconds ? 'stale' : 'ok';
}

/** Constant-time comparison of a shared secret (hash first to hide length). */
export async function sharedSecretMatches(header, secret) {
  if (typeof header !== 'string' || !header || !secret) return false;
  return constantTimeEqual(await sha256Hex(header), await sha256Hex(secret));
}

/** Cloudflare Notifications send their secret verbatim in cf-webhook-auth. */
export const notificationSecretMatches = sharedSecretMatches;
