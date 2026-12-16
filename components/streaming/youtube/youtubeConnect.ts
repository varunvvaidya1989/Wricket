import type { YouTubeConnectResult, YouTubeConnection } from '@/lib/streaming/contract';

export type { YouTubeConnectResult } from '@/lib/streaming/contract';

/**
 * Pure helpers for the "Connect YouTube" card and the youtube-connected
 * return route. No React Native imports, so they run in Vitest.
 * See docs/streaming/youtube-streaming-requirements.md (Y4) and
 * docs/streaming/youtube-research-platform.md §1, §3, §5.
 */

/** Required by the YouTube API Services Developer Policies (III.A.1, III.A.2). */
export const YOUTUBE_TERMS_URL = 'https://www.youtube.com/t/terms';
export const GOOGLE_PRIVACY_URL = 'https://policies.google.com/privacy';
/** Where a user can revoke SportStage's access from Google's side. */
export const GOOGLE_PERMISSIONS_URL = 'https://myaccount.google.com/permissions';
/** YouTube Help: enabling live streaming (verification, 24-hour wait). */
export const YOUTUBE_ENABLE_LIVE_URL = 'https://support.google.com/youtube/answer/2474026';
/** YouTube Help: feature eligibility (advanced features include embedding live streams). */
export const YOUTUBE_FEATURES_URL = 'https://support.google.com/youtube/answer/9890437';

/**
 * Where youtube-oauth-callback sends the user back (set by the server):
 * native `sportstage://youtube-connected?status=…`, web `/account?youtube=…`.
 * openAuthSessionAsync closes the browser when it sees this prefix.
 */
export const YOUTUBE_APP_RETURN_URL = 'sportstage://youtube-connected';

const CONNECT_RESULTS: readonly YouTubeConnectResult[] = [
  'connected', 'embed_not_ready', 'not_live_enabled', 'blocked', 'check_failed', 'cancelled', 'missing_scope', 'no_channel', 'error',
];

/** `connected` / `error` from the return link's query value; anything else is ignored. */
export function parseConnectResult(value: string | string[] | null | undefined): YouTubeConnectResult | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return CONNECT_RESULTS.find(result => result === raw);
}

/** The one-time claim nonce from the return link (opaque token characters only). */
export function parseConnectNonce(value: string | string[] | null | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(raw) ? raw : undefined;
}

/** `status` and `nonce` of the URL openAuthSessionAsync returned with, when it is our return link. */
export function returnFromUrl(url: string | undefined): { result?: YouTubeConnectResult; nonce?: string } {
  if (!url || !url.startsWith(YOUTUBE_APP_RETURN_URL)) return {};
  const query = url.slice(YOUTUBE_APP_RETURN_URL.length).replace(/^\/?\??/, '').split('#')[0];
  const out: { result?: YouTubeConnectResult; nonce?: string } = {};
  for (const part of query.split('&')) {
    const [key, value] = part.split('=');
    const decoded = value ? decodeURIComponent(value) : undefined;
    if (key === 'status') out.result = parseConnectResult(decoded);
    if (key === 'nonce') out.nonce = parseConnectNonce(decoded);
  }
  return out;
}

/** The `status` query value of the URL openAuthSessionAsync returned with, when it is our return link. */
export function resultFromReturnUrl(url: string | undefined): YouTubeConnectResult | undefined {
  return returnFromUrl(url).result;
}

export function connectResultMessage(result: YouTubeConnectResult | undefined): string | undefined {
  switch (result) {
    case 'connected': return 'YouTube channel connected. Its status is shown below.';
    case 'embed_not_ready': return 'YouTube channel connected. It can stream, but YouTube does not allow embedding yet, so matches use the SportStage channel until you turn on advanced features.';
    case 'not_live_enabled': return 'YouTube channel connected, but live streaming is not turned on yet. Matches use the SportStage channel until it is.';
    case 'blocked': return 'YouTube channel connected, but YouTube has restricted live streaming on it. SportStage cannot stream to YouTube for you while that lasts.';
    case 'check_failed': return 'YouTube channel connected, but its live check could not finish. Use "Check again".';
    case 'cancelled': return 'YouTube was not connected. Nothing was changed on your channel.';
    case 'missing_scope': return 'YouTube was not connected: SportStage needs permission to manage live streams. Please connect again and allow it.';
    case 'no_channel': return 'This Google account has no YouTube channel. Create one on YouTube, then connect again.';
    case 'error': return 'YouTube was not connected. Nothing was changed on your channel. Please try again.';
    default: return undefined;
  }
}

export type YouTubeConnectionState =
  | 'NOT_CONNECTED'
  | 'NEEDS_RECONNECT'
  /** Live and embedding work: matches stream to this channel and play inside SportStage. */
  | 'READY'
  /** Can stream but YouTube does not allow embedding yet: SportStage's channel is used. */
  | 'EMBED_NOT_READY'
  /** Live streaming is not enabled on the channel: SportStage's channel is used. */
  | 'LIVE_NOT_ENABLED'
  /** YouTube has blocked live streaming on this channel: no YouTube streams at all. */
  | 'BLOCKED';

export interface YouTubeConnectionSummary {
  state: YouTubeConnectionState;
  title: string;
  detail: string;
  /** What the user can do on YouTube to improve the state. */
  steps: string[];
  /** Help page for the steps, when there is one. */
  helpUrl?: string;
}

export function connectionState(connection: YouTubeConnection | undefined): YouTubeConnectionState {
  if (!connection || connection.status === 'NOT_CONNECTED') return 'NOT_CONNECTED';
  if (connection.liveBlocked) return 'BLOCKED';
  if (connection.status === 'NEEDS_RECONNECT') return 'NEEDS_RECONNECT';
  if (!connection.liveReady) return 'LIVE_NOT_ENABLED';
  if (!connection.embedReady) return 'EMBED_NOT_READY';
  return 'READY';
}

export function connectionSummary(connection: YouTubeConnection | undefined): YouTubeConnectionSummary {
  const channel = connection?.channelTitle ?? 'Your channel';
  switch (connectionState(connection)) {
    case 'NOT_CONNECTED':
      return {
        state: 'NOT_CONNECTED',
        title: 'Not connected',
        detail: 'Public match streams go to the SportStage YouTube channel. Connect your own channel to stream your matches there instead.',
        steps: [],
      };
    case 'NEEDS_RECONNECT':
      return {
        state: 'NEEDS_RECONNECT',
        title: `${channel}: reconnect needed`,
        detail: 'SportStage can no longer use this channel (access was removed or has expired). Until you reconnect, public streams go to the SportStage YouTube channel.',
        steps: ['Tap Connect YouTube and sign in with the same Google account.'],
      };
    case 'BLOCKED':
      return {
        state: 'BLOCKED',
        title: `${channel}: live streaming blocked by YouTube`,
        detail: 'YouTube has restricted live streaming on this channel, for example after a strike. While it is restricted you cannot stream to YouTube through SportStage, including on the SportStage channel. You can still stream to members only.',
        steps: ['Check YouTube Studio for the restriction and when it ends, then tap Check again.'],
        helpUrl: YOUTUBE_ENABLE_LIVE_URL,
      };
    case 'LIVE_NOT_ENABLED':
      return {
        state: 'LIVE_NOT_ENABLED',
        title: `${channel}: live streaming not enabled`,
        detail: 'This channel cannot go live yet, so public streams use the SportStage YouTube channel for now.',
        steps: [
          'Verify the channel with your phone number in YouTube Studio.',
          'Turn on live streaming. The first time, YouTube can take up to 24 hours.',
          'Come back and tap Check again.',
        ],
        helpUrl: YOUTUBE_ENABLE_LIVE_URL,
      };
    case 'EMBED_NOT_READY':
      return {
        state: 'EMBED_NOT_READY',
        title: `${channel}: can go live, cannot embed yet`,
        detail: 'YouTube only lets channels with advanced features show live streams inside other apps. Until then, public streams use the SportStage YouTube channel so viewers can watch in SportStage.',
        steps: [
          'In YouTube Studio open Settings → Channel → Feature eligibility.',
          'Turn on advanced features (ID or video verification, or enough channel history).',
          'Come back and tap Check again.',
        ],
        helpUrl: YOUTUBE_FEATURES_URL,
      };
    case 'READY':
      return {
        state: 'READY',
        title: `${channel}: ready`,
        detail: 'Public streams of matches you organise go live on this channel and play inside SportStage.',
        steps: [],
      };
  }
}

/** Express consent before connecting (Developer Policies III.E.3): what SportStage will do on the channel. */
export const CONNECT_CONSENT = [
  'When you connect, SportStage may, on your YouTube channel:',
  '• check whether it can go live (by creating and immediately deleting an unlisted test broadcast),',
  '• create a public live broadcast for each match you choose to stream publicly, and',
  '• end those broadcasts when the stream stops.',
  'SportStage does not upload, edit or delete your other videos. The recordings stay on your channel, and you stay in control of them in YouTube Studio.',
].join('\n');

export const REVOKE_NOTE = 'Disconnecting removes SportStage\'s access to the channel straight away and deletes what SportStage stored about it. You can also remove access in your Google Account security settings.';

export const TERMS_NOTE = 'By connecting you agree to the YouTube Terms of Service. Google\'s Privacy Policy applies to the data YouTube and Google hold.';
