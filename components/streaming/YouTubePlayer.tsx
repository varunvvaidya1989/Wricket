import React, { useCallback, useEffect, useMemo } from 'react';
import { Linking, StyleSheet } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';

import {
  YOUTUBE_EMBED_ORIGIN, parseYouTubePlayerMessage, youtubeErrorKind, youtubeNavigationAction, youtubePlayerHtml,
  type YouTubePlayerProps,
} from './youtubeEmbed';

/**
 * Native YouTube player: our own HTML loading the official IFrame Player API in
 * a WebView. `baseUrl` is our https origin so YouTube gets a Referer / client
 * identity (no error 153). Starts muted and inline; the player's own controls
 * unmute and go fullscreen. Nothing may be drawn over it (YouTube policy):
 * callers place their UI around it. Links inside the player open outside the app.
 */
export function YouTubePlayer({ videoId, onEvent, accessibilityLabel }: YouTubePlayerProps) {
  const html = useMemo(() => youtubePlayerHtml(videoId, YOUTUBE_EMBED_ORIGIN), [videoId]);
  useEffect(() => {
    if (!html) onEvent({ type: 'error', code: 2, error: youtubeErrorKind(2) });
  }, [html, onEvent]);
  const onMessage = useCallback((event: WebViewMessageEvent) => {
    const parsed = parseYouTubePlayerMessage(event.nativeEvent.data);
    if (parsed) onEvent(parsed);
  }, [onEvent]);
  const onShouldStartLoadWithRequest = useCallback((request: ShouldStartLoadRequest) => {
    // iOS also asks for sub-frames (the youtube.com player iframe itself): let those load.
    if (request.isTopFrame === false) return true;
    const action = youtubeNavigationAction(request.url, YOUTUBE_EMBED_ORIGIN);
    if (action === 'external') void Linking.openURL(request.url).catch(() => undefined);
    return action === 'allow';
  }, []);
  const onLoadFailed = useCallback(() => onEvent({ type: 'error', code: -1, error: youtubeErrorKind(-1) }), [onEvent]);
  if (!html) return null;
  return <WebView
    style={styles.webview}
    containerStyle={styles.webview}
    source={{ html, baseUrl: YOUTUBE_EMBED_ORIGIN }}
    originWhitelist={['https://*', 'about:*']}
    onMessage={onMessage}
    onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
    onError={onLoadFailed}
    javaScriptEnabled
    domStorageEnabled
    allowsInlineMediaPlayback
    mediaPlaybackRequiresUserAction={false}
    allowsFullscreenVideo
    allowsPictureInPictureMediaPlayback
    setSupportMultipleWindows={false}
    scrollEnabled={false}
    bounces={false}
    overScrollMode="never"
    accessibilityLabel={accessibilityLabel}
  />;
}

const styles = StyleSheet.create({
  webview: { flex: 1, backgroundColor: '#000000' },
});
