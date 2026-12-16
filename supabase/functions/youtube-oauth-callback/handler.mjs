import { APP_RETURN_URL, YOUTUBE_SCOPE } from '../_shared/youtube/constants.mjs';
import { randomToken, sha256Hex } from '../_shared/youtube/crypto.mjs';
import { YouTubeApiError } from '../_shared/youtube/errors.mjs';
import { checkLiveReadiness, readinessStatus } from '../_shared/youtube/readiness.mjs';

const STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const MAX_CODE_LENGTH = 2048;

/**
 * youtube-oauth-callback: Google's redirect target (public, verify_jwt off).
 * Validates and consumes the one-time state, exchanges the code (client
 * secret + PKCE verifier), checks the granted scope, reads the channel,
 * runs the readiness check, and parks the encrypted refresh token as a PENDING
 * connection with a one-time nonce (stored hashed, 10 min). It then 302s to
 *   native: sportstage://youtube-connected?status=<status>&nonce=<nonce>
 *   web:    <YOUTUBE_WEB_RETURN_URL>?youtube=<status>&nonce=<nonce>
 * Nothing is usable until the app calls youtube-connect { action: 'complete',
 * nonce } signed in as the same account that started the flow: a consent
 * link forwarded to someone else cannot attach their channel to the sender
 * (login CSRF). The nonce is sent only with a pending connection.
 * Status: connected | embed_not_ready | not_live_enabled | blocked |
 * check_failed | cancelled | missing_scope | no_channel | error.
 * An unknown, expired or replayed state gets a plain page (nowhere safe to send
 * the user). Tokens never appear in URLs, logs or responses.
 *
 * deps: { youtubeStore, youtubeConfig, oauth, api, cipher, now?, log? }.
 */
export function createYouTubeOAuthCallbackHandler(deps) {
  const now = deps.now ?? (() => new Date());
  return async request => {
    if (request.method !== 'GET') return page(405, 'Method not allowed.');
    if (!deps.youtubeStore || !deps.youtubeConfig?.enabled || !deps.oauth || !deps.api || !deps.cipher) {
      return page(503, 'Connecting YouTube is not available right now. Close this window and try again later.');
    }
    const params = new URL(request.url).searchParams;
    const state = params.get('state') ?? '';
    if (!STATE_PATTERN.test(state)) return page(400, 'This link is not valid. Close this window and start again from SportStage.');
    let pending;
    try {
      pending = await deps.youtubeStore.consumeOAuthState(await sha256Hex(state));
    } catch {
      deps.log?.('youtube-oauth-callback.failed', { step: 'state', kind: 'backend' });
      return page(503, 'Something went wrong. Close this window and try again.');
    }
    if (!pending) return page(400, 'This link has expired or was already used. Close this window and start again from SportStage.');
    const back = (status, nonce) => redirect(returnUrl(deps.youtubeConfig, pending.return_to, status, nonce));

    if (params.get('error')) return back(params.get('error') === 'access_denied' ? 'cancelled' : 'error');
    const code = params.get('code') ?? '';
    if (!code || code.length > MAX_CODE_LENGTH) return back('error');

    let step = 'exchange';
    try {
      const tokens = await deps.oauth.exchangeCode(code, pending.code_verifier ?? undefined);
      if (!tokens.scopes.includes(YOUTUBE_SCOPE)) {
        // Granular consent: the user unticked YouTube. Give the grant back.
        step = 'revoke';
        await deps.oauth.revoke(tokens.refreshToken ?? tokens.accessToken).catch(() => false);
        return back('missing_scope');
      }
      if (!tokens.refreshToken) return back('error');
      step = 'channel';
      const channel = await deps.api.channelsMine(tokens.accessToken);
      if (!channel) {
        await deps.oauth.revoke(tokens.refreshToken).catch(() => false);
        return back('no_channel');
      }
      step = 'readiness';
      let readiness = null;
      try {
        readiness = await checkLiveReadiness(deps.api, tokens.accessToken, { now: now(), log: deps.log });
      } catch (error) {
        deps.log?.('youtube-oauth-callback.readiness_unknown', { reason: error instanceof YouTubeApiError ? error.reason : 'backend' });
      }
      step = 'save';
      const sealed = await deps.cipher.encrypt(tokens.refreshToken, pending.account_id);
      const nonce = randomToken(32);
      await deps.youtubeStore.savePendingConnection({
        accountId: pending.account_id,
        nonceHash: await sha256Hex(nonce),
        channelId: channel.id,
        channelTitle: channel.title,
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        scopes: tokens.scopes,
        liveReady: readiness?.liveReady ?? false,
        embedReady: readiness?.embedReady ?? false,
        liveBlocked: readiness?.liveBlocked ?? false,
      });
      return back(readiness ? readinessStatus(readiness) : 'check_failed', nonce);
    } catch (error) {
      deps.log?.('youtube-oauth-callback.failed', { step, kind: error instanceof YouTubeApiError ? 'provider' : 'backend', reason: error instanceof YouTubeApiError ? error.reason : undefined });
      return back('error');
    }
  };
}

export function returnUrl(config, returnTo, status, nonce) {
  if (returnTo === 'web') {
    const url = new URL(config.webReturnUrl);
    url.searchParams.set('youtube', status);
    if (nonce) url.searchParams.set('nonce', nonce);
    return url.toString();
  }
  return `${APP_RETURN_URL}?status=${encodeURIComponent(status)}${nonce ? `&nonce=${encodeURIComponent(nonce)}` : ''}`;
}

const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  // The callback URL carries the one-time code: never send it on as a Referer.
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
});

function redirect(location) {
  return new Response(null, { status: 302, headers: { ...SECURITY_HEADERS, Location: location } });
}

function page(status, message) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<title>SportStage</title></head><body style="font-family:system-ui,sans-serif;margin:2rem"><h1>SportStage</h1><p>${message}</p></body></html>`;
  return new Response(html, {
    status,
    headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" },
  });
}
