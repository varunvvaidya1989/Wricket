import { describe, expect, it } from 'vitest';

import { YOUTUBE_SPOILER_DELAY_MS, type MatchStream, type YouTubeStreamInfo } from '@/lib/streaming/contract';

import {
  YOUTUBE_EMBED_ORIGIN, isValidYouTubeVideoId, parseYouTubePlayerMessage, safeWatchUrl, scriptLiteral,
  youtubeEmbedUrl, youtubeErrorKind, youtubeHold, youtubeNavigationAction, youtubePlayerHtml,
  youtubeSpoilerDelayMs, youtubeViewState,
} from './youtubeEmbed';

const info = (overrides: Partial<YouTubeStreamInfo> = {}): YouTubeStreamInfo => ({
  videoId: 'dQw4w9WgXcQ', channelKind: 'SPORTSTAGE', embeddable: true,
  watchUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', latency: 'low', ...overrides,
});

const stream = (overrides: Partial<MatchStream> = {}): Pick<MatchStream, 'status' | 'youtube' | 'burnedInScore'> => ({
  status: 'LIVE', youtube: info(), burnedInScore: false, ...overrides,
});

describe('video ids and URLs', () => {
  it('accepts YouTube ids and rejects anything with other characters', () => {
    expect(isValidYouTubeVideoId('dQw4w9WgXcQ')).toBe(true);
    expect(isValidYouTubeVideoId('a-b_C123456')).toBe(true);
    for (const bad of ['', 'abc', '"><script>', 'dQw4w9WgXcQ&x=1', 'id with space', '../../etc', 'a'.repeat(65), undefined, null]) {
      expect(isValidYouTubeVideoId(bad)).toBe(false);
    }
  });

  it('builds the embed URL with playsinline, muted autoplay, rel=0, the JS API and the origin', () => {
    const url = new URL(youtubeEmbedUrl('dQw4w9WgXcQ', YOUTUBE_EMBED_ORIGIN)!);
    expect(url.origin + url.pathname).toBe('https://www.youtube.com/embed/dQw4w9WgXcQ');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      autoplay: '1', mute: '1', playsinline: '1', rel: '0', enablejsapi: '1', controls: '1', origin: 'https://sportstageapp.expo.app',
    });
  });

  it('refuses to build an embed URL or HTML for an unsafe id', () => {
    expect(youtubeEmbedUrl('x"/><script>alert(1)</script>', YOUTUBE_EMBED_ORIGIN)).toBeUndefined();
    expect(youtubePlayerHtml('</script><script>alert(1)</script>')).toBeUndefined();
  });

  it('keeps YouTube watch URLs and rebuilds anything else from the id', () => {
    expect(safeWatchUrl(info())).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(safeWatchUrl({ videoId: 'dQw4w9WgXcQ', watchUrl: 'https://youtu.be/dQw4w9WgXcQ' })).toBe('https://youtu.be/dQw4w9WgXcQ');
    expect(safeWatchUrl({ videoId: 'dQw4w9WgXcQ', watchUrl: 'javascript:alert(1)' })).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(safeWatchUrl({ videoId: 'dQw4w9WgXcQ', watchUrl: 'https://evil.example/youtube.com/' })).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(safeWatchUrl({ videoId: 'a&b=c', watchUrl: undefined })).toBe('https://www.youtube.com/watch?v=a%26b%3Dc');
  });
});

describe('native player HTML', () => {
  it('loads the IFrame API with the video id, origin and player parameters', () => {
    const html = youtubePlayerHtml('dQw4w9WgXcQ')!;
    expect(html).toContain("tag.src = 'https://www.youtube.com/iframe_api'");
    expect(html).toContain('var VIDEO_ID = "dQw4w9WgXcQ";');
    expect(html).toContain('"origin":"https://sportstageapp.expo.app"');
    expect(html).toContain('"playsinline":1');
    expect(html).toContain('"mute":1');
    expect(html).toContain('"autoplay":1');
    expect(html).toContain('"rel":0');
    expect(html).toContain('window.ReactNativeWebView.postMessage');
    expect(html).toContain('onAutoplayBlocked');
  });

  it('escapes script literals so no value can close the script or break the string', () => {
    const literal = scriptLiteral('</script><img src=x onerror=alert(1)>&\u2028\u2029"');
    expect(literal).not.toMatch(/[<>&\u2028\u2029]/);
    expect(literal).toContain('\\"');
    // Still the same value once evaluated as JS.
    expect(JSON.parse(literal)).toBe('</script><img src=x onerror=alert(1)>&\u2028\u2029"');
    const html = youtubePlayerHtml('dQw4w9WgXcQ', 'https://x.example/</script>')!;
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });
});

describe('player messages and errors', () => {
  it('maps IFrame API error codes', () => {
    expect(youtubeErrorKind(2)).toBe('invalidParameter');
    expect(youtubeErrorKind(5)).toBe('html5');
    expect(youtubeErrorKind(100)).toBe('notFound');
    expect(youtubeErrorKind(101)).toBe('embedNotAllowed');
    expect(youtubeErrorKind(150)).toBe('embedNotAllowed');
    expect(youtubeErrorKind(153)).toBe('identity');
    expect(youtubeErrorKind(-1)).toBe('loadFailed');
    expect(youtubeErrorKind(999)).toBe('unknown');
  });

  it('parses ready, state, error and autoplay-blocked messages from JSON or objects', () => {
    expect(parseYouTubePlayerMessage('{"type":"ready"}')).toEqual({ type: 'ready' });
    expect(parseYouTubePlayerMessage({ type: 'state', state: 1 })).toEqual({ type: 'playing' });
    expect(parseYouTubePlayerMessage({ type: 'state', state: 2 })).toEqual({ type: 'paused' });
    expect(parseYouTubePlayerMessage({ type: 'state', state: 0 })).toEqual({ type: 'ended' });
    expect(parseYouTubePlayerMessage({ type: 'state', state: 3 })).toEqual({ type: 'buffering' });
    expect(parseYouTubePlayerMessage({ type: 'state', state: -1 })).toEqual({ type: 'unstarted' });
    expect(parseYouTubePlayerMessage({ type: 'state', state: 5 })).toEqual({ type: 'cued' });
    expect(parseYouTubePlayerMessage('{"type":"error","code":150}')).toEqual({ type: 'error', code: 150, error: 'embedNotAllowed' });
    expect(parseYouTubePlayerMessage('{"type":"error","code":153}')).toEqual({ type: 'error', code: 153, error: 'identity' });
    expect(parseYouTubePlayerMessage({ type: 'autoplayBlocked' })).toEqual({ type: 'autoplayBlocked' });
  });

  it('ignores malformed or unknown messages', () => {
    for (const raw of ['not json', '{"type":"state","state":4}', '{"type":"other"}', '[]', 'null', 42, null, undefined, { type: 'state', state: '1' }, `{"type":"ready","pad":"${'x'.repeat(1_000)}"}`]) {
      expect(parseYouTubePlayerMessage(raw)).toBeUndefined();
    }
  });
});

describe('WebView navigation', () => {
  it('allows the player page and sends other https links outside the app', () => {
    expect(youtubeNavigationAction('about:blank')).toBe('allow');
    expect(youtubeNavigationAction('https://sportstageapp.expo.app')).toBe('allow');
    expect(youtubeNavigationAction('https://sportstageapp.expo.app/')).toBe('allow');
    expect(youtubeNavigationAction('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('external');
    expect(youtubeNavigationAction('https://sportstageapp.expo.app.evil.example/')).toBe('external');
    expect(youtubeNavigationAction('intent://x#Intent;end')).toBe('block');
    expect(youtubeNavigationAction('javascript:alert(1)')).toBe('block');
  });
});

describe('spoiler delay', () => {
  it('uses the fixed delay for the latency mode, low by default', () => {
    expect(youtubeSpoilerDelayMs('normal')).toBe(YOUTUBE_SPOILER_DELAY_MS.normal);
    expect(youtubeSpoilerDelayMs('low')).toBe(YOUTUBE_SPOILER_DELAY_MS.low);
    expect(youtubeSpoilerDelayMs('ultraLow')).toBe(YOUTUBE_SPOILER_DELAY_MS.ultraLow);
    expect(youtubeSpoilerDelayMs(undefined)).toBe(YOUTUBE_SPOILER_DELAY_MS.low);
  });
});

describe('player choice', () => {
  it('embeds an embeddable live stream with the score bar below', () => {
    expect(youtubeViewState(stream())).toMatchObject({ kind: 'embed', phase: 'live', videoId: 'dQw4w9WgXcQ', showScoreBar: true, badge: 'LIVE' });
    expect(youtubeViewState(stream({ status: 'RECONNECTING' }))).toMatchObject({ kind: 'embed', phase: 'live', showScoreBar: true });
  });

  it('links out when the stream is not embeddable or the id is unsafe', () => {
    expect(youtubeViewState(stream({ youtube: info({ embeddable: false }) }))).toMatchObject({ kind: 'linkOut', title: 'Watch on YouTube', retry: false, showScoreBar: true, watchUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
    expect(youtubeViewState(stream({ youtube: info({ videoId: '<bad id>', watchUrl: 'https://www.youtube.com/watch?v=%3Cbad%20id%3E' }) })).kind).toBe('linkOut');
  });

  it('links out on player errors, with Retry only for transient ones', () => {
    for (const error of ['embedNotAllowed', 'identity', 'notFound', 'invalidParameter'] as const) {
      expect(youtubeViewState(stream(), { playerError: error })).toMatchObject({ kind: 'linkOut', retry: false });
    }
    for (const error of ['html5', 'loadFailed', 'unknown'] as const) {
      expect(youtubeViewState(stream(), { playerError: error })).toMatchObject({ kind: 'linkOut', retry: true });
    }
  });

  it('hides our score bar when the score is burned into the video', () => {
    expect(youtubeViewState(stream({ burnedInScore: true }))).toMatchObject({ kind: 'embed', showScoreBar: false });
    expect(youtubeViewState(stream({ burnedInScore: true, youtube: info({ embeddable: false }) }))).toMatchObject({ kind: 'linkOut', showScoreBar: false });
  });

  it('shows starting soon before the broadcast is live or before the video id is known', () => {
    expect(youtubeViewState(stream({ status: 'CREATED' }))).toMatchObject({ kind: 'starting', showScoreBar: false });
    expect(youtubeViewState(stream({ youtube: undefined }))).toMatchObject({ kind: 'starting', detail: 'Connecting to the stream…' });
  });

  it('plays the recording after the end without a score bar, and reports failures', () => {
    expect(youtubeViewState(stream({ status: 'ENDED' }))).toMatchObject({ kind: 'embed', phase: 'recording', showScoreBar: false, badge: 'REPLAY' });
    expect(youtubeViewState(stream({ status: 'ENDED', youtube: undefined }))).toMatchObject({ kind: 'ended' });
    expect(youtubeViewState(stream({ status: 'FAILED' }))).toMatchObject({ kind: 'unavailable', showScoreBar: false });
  });
});

describe('spoiler hold', () => {
  it('holds while the embedded player is not playing, never for a link-out card, always outside the live phase', () => {
    const live = youtubeViewState(stream());
    expect(youtubeHold(live, true)).toBe(false);
    expect(youtubeHold(live, false)).toBe(true);
    expect(youtubeHold(youtubeViewState(stream({ youtube: info({ embeddable: false }) })), false)).toBe(false);
    expect(youtubeHold(youtubeViewState(stream({ status: 'ENDED' })), true)).toBe(true);
    expect(youtubeHold(youtubeViewState(stream({ status: 'CREATED' })), false)).toBe(true);
  });
});

describe('player navigation (review L5)', () => {
  it('never lets the top frame load a data: URL', () => {
    expect(youtubeNavigationAction('data:text/html,<script>alert(1)</script>')).toBe('block');
    expect(youtubeNavigationAction('about:blank')).toBe('allow');
  });
});
