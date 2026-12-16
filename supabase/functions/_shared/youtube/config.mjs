import { DEFAULT_WEB_RETURN_URL } from './constants.mjs';
import { parseTokenKey } from './crypto.mjs';

/**
 * YouTube Edge Function secrets. Returns null unless YOUTUBE_CLIENT_ID,
 * YOUTUBE_CLIENT_SECRET, an https YOUTUBE_REDIRECT_URI and a 32-byte base64
 * YOUTUBE_TOKEN_KEY are all set. `enabled` is the server switch
 * (YOUTUBE_ENABLED = "true"): off, nobody can connect or stream to YouTube,
 * but existing connections can still be viewed, disconnected and revoked, and
 * active YouTube streams can still be ended. The SportStage fallback
 * channel is used only when YOUTUBE_FALLBACK_ENABLED is "true" and
 * YOUTUBE_FALLBACK_REFRESH_TOKEN is set. Never log the returned object.
 */
export function readYouTubeConfig(getEnv) {
  const clientId = getEnv('YOUTUBE_CLIENT_ID')?.trim();
  const clientSecret = getEnv('YOUTUBE_CLIENT_SECRET')?.trim();
  const redirectUri = getEnv('YOUTUBE_REDIRECT_URI')?.trim();
  const tokenKey = parseTokenKey(getEnv('YOUTUBE_TOKEN_KEY'));
  if (!clientId || !clientSecret || !redirectUri || !isHttpsUrl(redirectUri) || !tokenKey) return null;
  const fallbackRefreshToken = getEnv('YOUTUBE_FALLBACK_REFRESH_TOKEN')?.trim() || null;
  const fallbackEnabled = getEnv('YOUTUBE_FALLBACK_ENABLED')?.trim().toLowerCase() === 'true' && Boolean(fallbackRefreshToken);
  const webReturn = getEnv('YOUTUBE_WEB_RETURN_URL')?.trim();
  return {
    enabled: getEnv('YOUTUBE_ENABLED')?.trim().toLowerCase() === 'true',
    clientId,
    clientSecret,
    redirectUri,
    tokenKey,
    fallbackRefreshToken: fallbackEnabled ? fallbackRefreshToken : null,
    fallbackEnabled,
    webReturnUrl: webReturn && isHttpsUrl(webReturn) ? webReturn : DEFAULT_WEB_RETURN_URL,
  };
}

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}
