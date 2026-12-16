import { YOUTUBE_SPOILER_DELAY_MS, type MatchStream, type YouTubeLatency } from '@/lib/streaming/contract';

/**
 * Pure logic behind the YouTube player (docs/streaming/youtube-streaming-requirements.md
 * Y3, research: youtube-research-platform.md §4-§6). No React here so it can be tested.
 */

/**
 * Our https origin. Native WebViews load the player HTML with this as `baseUrl`
 * so YouTube receives a Referer / client identity (without it: error 153), and
 * it is the `origin` player parameter. Web uses the page's own origin.
 */
export const YOUTUBE_EMBED_ORIGIN = 'https://sportstageapp.expo.app';

export const YOUTUBE_TERMS_URL = 'https://www.youtube.com/t/terms';
export const GOOGLE_PRIVACY_URL = 'https://policies.google.com/privacy';

/** YouTube's player minimum (Required Minimum Functionality). */
export const YOUTUBE_PLAYER_MIN_SIZE = 200;

/** YouTube video ids are 11 characters of [A-Za-z0-9_-]; accept a little slack, never other characters. */
const VIDEO_ID = /^[A-Za-z0-9_-]{6,64}$/;

export function isValidYouTubeVideoId(videoId: string | undefined | null): videoId is string {
  return typeof videoId === 'string' && VIDEO_ID.test(videoId);
}

export function youtubeWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

/** The link-out target: the stored watch URL when it is a YouTube https URL, else one rebuilt from the id. */
export function safeWatchUrl(info: { videoId: string; watchUrl?: string }): string {
  const stored = info.watchUrl;
  if (stored && /^https:\/\/(www\.|m\.)?youtube\.com\/|^https:\/\/youtu\.be\//.test(stored)) return stored;
  return youtubeWatchUrl(info.videoId);
}

/** Player parameters (https://developers.google.com/youtube/player_parameters). */
export function youtubePlayerVars(origin: string) {
  return { autoplay: 1, mute: 1, playsinline: 1, rel: 0, enablejsapi: 1, controls: 1, origin } as const;
}

/** Embed URL for a plain iframe; undefined for an invalid id. */
export function youtubeEmbedUrl(videoId: string, origin: string): string | undefined {
  if (!isValidYouTubeVideoId(videoId)) return undefined;
  const params = new URLSearchParams(Object.entries(youtubePlayerVars(origin)).map(([key, value]) => [key, String(value)]));
  return `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?${params.toString()}`;
}

/**
 * A value as a JavaScript literal that is safe inside an inline <script>:
 * JSON plus escapes for `<`, `>`, `&` and the JS line separators, so no input
 * can close the script tag or break out of the string.
 */
export function scriptLiteral(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * HTML for the native WebView: loads the official IFrame Player API and posts
 * player events to React Native as JSON ({type:'ready'|'state'|'error'|'autoplayBlocked'}).
 * Load it with `source={{ html, baseUrl: origin }}`. Undefined for an invalid id.
 */
export function youtubePlayerHtml(videoId: string, origin: string = YOUTUBE_EMBED_ORIGIN): string | undefined {
  if (!isValidYouTubeVideoId(videoId)) return undefined;
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>html,body{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden}#player{position:absolute;top:0;left:0;width:100%;height:100%}</style>
</head><body><div id="player"></div>
<script>
(function () {
  var VIDEO_ID = ${scriptLiteral(videoId)};
  var PLAYER_VARS = ${scriptLiteral(youtubePlayerVars(origin))};
  function send(message) {
    try { window.ReactNativeWebView.postMessage(JSON.stringify(message)); } catch (e) {}
  }
  window.onYouTubeIframeAPIReady = function () {
    new YT.Player('player', {
      width: '100%', height: '100%', videoId: VIDEO_ID, playerVars: PLAYER_VARS,
      events: {
        onReady: function (event) { send({ type: 'ready' }); try { event.target.mute(); event.target.playVideo(); } catch (e) {} },
        onStateChange: function (event) { send({ type: 'state', state: event.data }); },
        onError: function (event) { send({ type: 'error', code: event.data }); },
        onAutoplayBlocked: function () { send({ type: 'autoplayBlocked' }); }
      }
    });
  };
  var tag = document.createElement('script');
  tag.src = 'https://www.youtube.com/iframe_api';
  tag.onerror = function () { send({ type: 'error', code: -1 }); };
  document.head.appendChild(tag);
})();
</script>
</body></html>`;
}

/** Why the YouTube player failed (IFrame API onError codes; -1 = the API or page did not load). */
export type YouTubePlayerErrorKind = 'invalidParameter' | 'html5' | 'notFound' | 'embedNotAllowed' | 'identity' | 'loadFailed' | 'unknown';

export function youtubeErrorKind(code: number): YouTubePlayerErrorKind {
  switch (code) {
    case 2: return 'invalidParameter';
    case 5: return 'html5';
    case 100: return 'notFound';
    case 101:
    case 150: return 'embedNotAllowed';
    case 153: return 'identity';
    case -1: return 'loadFailed';
    default: return 'unknown';
  }
}

export type YouTubePlayerEvent =
  | { type: 'ready' }
  | { type: 'unstarted' | 'playing' | 'paused' | 'buffering' | 'ended' | 'cued' }
  | { type: 'autoplayBlocked' }
  | { type: 'error'; code: number; error: YouTubePlayerErrorKind };

const STATES: Record<number, Exclude<YouTubePlayerEvent['type'], 'ready' | 'autoplayBlocked' | 'error'>> = {
  [-1]: 'unstarted', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'cued',
};

/**
 * A raw player message ({type:'ready'|'state'|'error'|'autoplayBlocked'}, as an
 * object or the JSON string the WebView posts) as a typed event. Anything else
 * (malformed, unknown) is ignored: the WebView is not trusted to send only ours.
 */
export function parseYouTubePlayerMessage(raw: unknown): YouTubePlayerEvent | undefined {
  let value = raw;
  if (typeof value === 'string') {
    if (value.length > 1_000) return undefined;
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (!value || typeof value !== 'object') return undefined;
  const message = value as { type?: unknown; state?: unknown; code?: unknown };
  switch (message.type) {
    case 'ready': return { type: 'ready' };
    case 'autoplayBlocked': return { type: 'autoplayBlocked' };
    case 'state': {
      const state = typeof message.state === 'number' ? STATES[message.state] : undefined;
      return state ? { type: state } : undefined;
    }
    case 'error': {
      const code = typeof message.code === 'number' && Number.isFinite(message.code) ? message.code : 0;
      return { type: 'error', code, error: youtubeErrorKind(code) };
    }
    default: return undefined;
  }
}

/** What a top-frame navigation inside the native player WebView should do. */
export function youtubeNavigationAction(url: string, origin: string = YOUTUBE_EMBED_ORIGIN): 'allow' | 'external' | 'block' {
  if (url === 'about:blank' || url.startsWith('about:srcdoc')) return 'allow';
  const base = origin.endsWith('/') ? origin : `${origin}/`;
  if (url === origin || url.startsWith(base)) return 'allow';
  // Links inside the player (YouTube logo, title, "Watch on YouTube") open outside the app.
  if (/^https:\/\//i.test(url)) return 'external';
  return 'block';
}

/** YouTube's viewer delay for the stream's latency mode (we cannot measure inside YouTube's player). */
export function youtubeSpoilerDelayMs(latency: YouTubeLatency | undefined): number {
  return YOUTUBE_SPOILER_DELAY_MS[latency ?? 'low'] ?? YOUTUBE_SPOILER_DELAY_MS.low;
}

export function isYouTubeStream(stream: Pick<MatchStream, 'provider'>): boolean {
  return stream.provider === 'YOUTUBE';
}

export type YouTubeViewKind = 'starting' | 'embed' | 'linkOut' | 'ended' | 'unavailable';

export interface YouTubeViewState {
  kind: YouTubeViewKind;
  /** Live broadcast (LIVE/RECONNECTING) vs the recording after the end. */
  phase: 'upcoming' | 'live' | 'recording' | 'over';
  videoId?: string;
  watchUrl?: string;
  title?: string;
  detail?: string;
  /** Retry makes sense (a transient player error). */
  retry: boolean;
  /** Our score bar (below the player, never over it). */
  showScoreBar: boolean;
  badge: string;
}

export interface YouTubeViewInput {
  /** The last player error, if the current player failed. */
  playerError?: YouTubePlayerErrorKind;
}

const LINK_OUT_DETAIL: Record<YouTubePlayerErrorKind | 'notEmbeddable', string> = {
  notEmbeddable: 'This channel does not allow playback inside other apps yet.',
  embedNotAllowed: 'This channel does not allow playback inside other apps yet.',
  identity: 'YouTube could not play the video here.',
  notFound: 'YouTube says this video is not available.',
  invalidParameter: 'YouTube could not play the video here.',
  html5: 'The video could not play here.',
  loadFailed: 'The YouTube player could not be loaded. Check your connection.',
  unknown: 'The video could not play here.',
};

/** Errors worth a Retry: the others will fail the same way again. */
export function isTransientYouTubeError(error: YouTubePlayerErrorKind): boolean {
  return error === 'html5' || error === 'loadFailed' || error === 'unknown';
}

/**
 * Embedded player, a "Watch on YouTube" card, or a message, for a YouTube stream.
 * Not embeddable or any player error → link out. After the end the same video
 * id plays the recording (DVR, record from start) without a score bar.
 */
export function youtubeViewState(stream: Pick<MatchStream, 'status' | 'youtube' | 'burnedInScore'>, input: YouTubeViewInput = {}): YouTubeViewState {
  const info = stream.youtube;
  const live = stream.status === 'LIVE' || stream.status === 'RECONNECTING';
  const phase = stream.status === 'CREATED' ? 'upcoming' : live ? 'live' : stream.status === 'ENDED' ? 'recording' : 'over';
  const badge = live ? 'LIVE' : stream.status === 'ENDED' ? 'REPLAY' : stream.status === 'CREATED' ? 'UPCOMING' : 'VIDEO';
  if (stream.status === 'CREATED' || (live && !info)) {
    return {
      kind: 'starting', phase: 'upcoming', title: 'Starting soon', retry: false, showScoreBar: false, badge: 'UPCOMING',
      detail: stream.status === 'CREATED' ? 'The video will appear here when the stream goes live.' : 'Connecting to the stream…',
    };
  }
  if (stream.status === 'FAILED' || !info) {
    if (stream.status === 'ENDED') return { kind: 'ended', phase: 'over', title: 'Stream ended', retry: false, showScoreBar: false, badge: 'ENDED' };
    return { kind: 'unavailable', phase: 'over', title: 'Video unavailable', detail: 'The stream stopped because of a problem.', retry: false, showScoreBar: false, badge: 'VIDEO' };
  }
  const watchUrl = safeWatchUrl(info);
  const showScoreBar = live && !stream.burnedInScore;
  const validId = isValidYouTubeVideoId(info.videoId);
  const reason = !info.embeddable || !validId ? 'notEmbeddable' : input.playerError;
  if (reason) {
    return {
      kind: 'linkOut', phase, watchUrl, title: 'Watch on YouTube', detail: LINK_OUT_DETAIL[reason],
      retry: reason !== 'notEmbeddable' && isTransientYouTubeError(reason), showScoreBar, badge,
    };
  }
  return { kind: 'embed', phase, videoId: info.videoId, watchUrl, retry: false, showScoreBar, badge };
}

/**
 * Spoiler hold for YouTube: an embedded player holds the score while it is not
 * playing (paused, buffering, ended, error, autoplay blocked); a link-out card
 * cannot see the viewer's player, so it never holds and only applies the delay.
 */
export function youtubeHold(view: Pick<YouTubeViewState, 'kind' | 'phase'>, playing: boolean): boolean {
  if (view.phase !== 'live') return true;
  if (view.kind === 'linkOut') return false;
  return view.kind !== 'embed' || !playing;
}

/** Props shared by the native (WebView) and web (iframe) YouTube players. */
export interface YouTubePlayerProps {
  /** A validated id (isValidYouTubeVideoId); invalid ids render nothing and report an error. */
  videoId: string;
  /** Every player event: ready, state changes, autoplay blocked, errors. */
  onEvent: (event: YouTubePlayerEvent) => void;
  accessibilityLabel?: string;
}
