import { YOUTUBE_BLOCKED_REASONS, YOUTUBE_NOT_LIVE_REASONS, YOUTUBE_NO_EMBED_REASONS } from './constants.mjs';
import { hasReason } from './errors.mjs';

/**
 * Live readiness check (requirements Y2). YouTube has no "live enabled" field,
 * so create a throwaway unlisted broadcast with embedding on, then delete it:
 *   success                     -> live and embed ready
 *   invalidEmbedSetting         -> live ready, not embed ready
 *   liveStreamingNotEnabled     -> not live ready
 *   livePermissionBlocked / insufficientLivePermissions -> live_blocked
 * Any other failure (quota, network, 5xx) is rethrown: readiness unknown.
 * Costs 2 quota units.
 */
export async function checkLiveReadiness(api, accessToken, { now = new Date(), log } = {}) {
  let broadcast;
  try {
    broadcast = await api.insertBroadcast(accessToken, {
      title: 'SportStage live check (deleted automatically)',
      description: 'SportStage created this to check that the channel can stream live. It is deleted straight away.',
      scheduledStartTime: new Date(now.getTime() + 3_600_000).toISOString(),
      privacyStatus: 'unlisted',
      madeForKids: false,
      latency: 'low',
      enableEmbed: true,
    });
  } catch (error) {
    if (hasReason(error, YOUTUBE_BLOCKED_REASONS)) return { liveReady: false, embedReady: false, liveBlocked: true };
    if (hasReason(error, YOUTUBE_NOT_LIVE_REASONS)) return { liveReady: false, embedReady: false, liveBlocked: false };
    if (hasReason(error, YOUTUBE_NO_EMBED_REASONS)) return { liveReady: true, embedReady: false, liveBlocked: false };
    throw error;
  }
  try {
    await api.deleteBroadcast(accessToken, broadcast.id);
  } catch (error) {
    log?.('youtube.readiness.cleanup_failed', { reason: error?.reason ?? 'unknown' });
  }
  return { liveReady: true, embedReady: true, liveBlocked: false };
}

/** Status word for the app deep link after connecting (sportstage://youtube-connected?status=...). */
export function readinessStatus({ liveReady, embedReady, liveBlocked }) {
  if (liveBlocked) return 'blocked';
  if (!liveReady) return 'not_live_enabled';
  if (!embedReady) return 'embed_not_ready';
  return 'connected';
}
