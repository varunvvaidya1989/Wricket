import React, { useEffect, useRef } from 'react';
import { View } from 'react-native';

import {
  isValidYouTubeVideoId, parseYouTubePlayerMessage, youtubeErrorKind, youtubePlayerVars,
  type YouTubePlayerProps,
} from './youtubeEmbed';

interface YTPlayerInstance { mute(): void; playVideo(): void; destroy(): void }
interface YTNamespace {
  Player: new (element: HTMLElement, options: {
    width: string; height: string; videoId: string; host?: string;
    playerVars: Record<string, string | number>;
    events: Record<string, (event: { data?: unknown; target: YTPlayerInstance }) => void>;
  }) => YTPlayerInstance;
}
type YouTubeWindow = Window & { YT?: Partial<YTNamespace>; onYouTubeIframeAPIReady?: () => void };

const API_URL = 'https://www.youtube.com/iframe_api';
let apiPromise: Promise<YTNamespace> | undefined;

/** Loads the official IFrame Player API once per page. */
function loadYouTubeApi(): Promise<YTNamespace> {
  const win = window as YouTubeWindow;
  if (win.YT?.Player) return Promise.resolve(win.YT as YTNamespace);
  if (apiPromise) return apiPromise;
  apiPromise = new Promise<YTNamespace>((resolve, reject) => {
    const previous = win.onYouTubeIframeAPIReady;
    win.onYouTubeIframeAPIReady = () => {
      previous?.();
      if (win.YT?.Player) resolve(win.YT as YTNamespace);
      else reject(new Error('YouTube API unavailable'));
    };
    const tag = document.createElement('script');
    tag.src = API_URL;
    tag.async = true;
    tag.onerror = () => { apiPromise = undefined; tag.remove(); reject(new Error('YouTube API failed to load')); };
    document.head.appendChild(tag);
  });
  return apiPromise;
}

/**
 * Web YouTube player: the official IFrame Player API (an <iframe> from
 * youtube.com) with this page's origin, playsinline, muted autoplay and rel=0.
 * Nothing may be drawn over it (YouTube policy): callers place their UI around it.
 */
export function YouTubePlayer({ videoId, onEvent, accessibilityLabel }: YouTubePlayerProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    const container = host.current;
    const emit = (raw: unknown) => { const parsed = parseYouTubePlayerMessage(raw); if (parsed) onEventRef.current(parsed); };
    if (!container) return;
    if (!isValidYouTubeVideoId(videoId)) { onEventRef.current({ type: 'error', code: 2, error: youtubeErrorKind(2) }); return; }
    let cancelled = false;
    let player: YTPlayerInstance | undefined;
    // The API replaces this element with its iframe; React only owns the container.
    const target = document.createElement('div');
    target.style.width = '100%';
    target.style.height = '100%';
    container.appendChild(target);
    loadYouTubeApi().then(YT => {
      if (cancelled) return;
      player = new YT.Player(target, {
        width: '100%', height: '100%', videoId,
        playerVars: { ...youtubePlayerVars(window.location.origin) },
        events: {
          onReady: event => { emit({ type: 'ready' }); try { event.target.mute(); event.target.playVideo(); } catch { /* player gone */ } },
          onStateChange: event => emit({ type: 'state', state: event.data }),
          onError: event => emit({ type: 'error', code: event.data }),
          onAutoplayBlocked: () => emit({ type: 'autoplayBlocked' }),
        },
      });
    }).catch(() => { if (!cancelled) emit({ type: 'error', code: -1 }); });
    return () => {
      cancelled = true;
      try { player?.destroy(); } catch { /* already gone */ }
      container.replaceChildren();
    };
  }, [videoId]);

  return <View style={{ flex: 1, backgroundColor: '#000000' }} accessibilityLabel={accessibilityLabel}>
    <div ref={host} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />
  </View>;
}
