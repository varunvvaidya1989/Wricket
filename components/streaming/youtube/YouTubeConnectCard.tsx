import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Linking, Platform, Pressable, StyleSheet, View } from 'react-native';
import * as WebBrowser from 'expo-web-browser';

import { StageButton, StageNotice, StageText } from '@/components/sports/platform/StageUI';
import type { YouTubeConnection } from '@/lib/streaming/contract';
import { StreamApiError } from '@/lib/streaming/streamApi';
import { youtubeConnectionApi } from '@/lib/streaming/youtubeConnectionApi';
import { radius, spacing } from '@/lib/theme/spacing';
import { colors } from '@/lib/wricket/presentation/design';

import {
  CONNECT_CONSENT,
  GOOGLE_PERMISSIONS_URL,
  GOOGLE_PRIVACY_URL,
  REVOKE_NOTE,
  TERMS_NOTE,
  YOUTUBE_APP_RETURN_URL,
  YOUTUBE_TERMS_URL,
  connectResultMessage,
  connectionSummary,
  returnFromUrl,
  type YouTubeConnectResult,
} from './youtubeConnect';

type Busy = 'load' | 'connect' | 'refresh' | 'disconnect';

function errorMessage(cause: unknown, fallback: string): string {
  // StreamApiError messages come from our own Edge Functions and are user-facing.
  return cause instanceof StreamApiError ? cause.message : fallback;
}

function confirmDisconnect(onConfirm: () => void) {
  const title = 'Disconnect YouTube?';
  const message = `${REVOKE_NOTE} Videos already on your channel stay there.`;
  if (Platform.OS === 'web') {
    if (globalThis.confirm(`${title}\n\n${message}`)) onConfirm();
    return;
  }
  Alert.alert(title, message, [
    { text: 'Keep connected', style: 'cancel' },
    { text: 'Disconnect', style: 'destructive', onPress: onConfirm },
  ]);
}

/**
 * "Connect YouTube" card (requirements Y4). The caller checks
 * isLiveVideoEnabled(). Google sign-in opens in the system browser
 * (openAuthSessionAsync on native, a normal redirect on web), never in an
 * embedded WebView (Google blocks those). Tokens never reach the app.
 *
 * `result`: the `status` the OAuth callback returned with (deep link or
 * web `?youtube=`), shown once and followed by a fresh status check.
 */
export function YouTubeConnectCard({ result, nonce }: { result?: YouTubeConnectResult; nonce?: string }) {
  const [connection, setConnection] = useState<YouTubeConnection>();
  const [busy, setBusy] = useState<Busy | undefined>('load');
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState(() => connectResultMessage(result));
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const run = useCallback(async (kind: Busy, action: () => Promise<YouTubeConnection | undefined>, fallback: string) => {
    setBusy(kind);
    setError(undefined);
    try {
      const next = await action();
      if (mounted.current && next) setConnection(next);
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause, fallback));
    } finally {
      if (mounted.current) setBusy(undefined);
    }
  }, []);

  // Returning from Google with a nonce: claim the pending connection for this
  // account first (nothing is usable until then). Otherwise the function's
  // status carries the server switches; the database alone does not.
  useEffect(() => {
    setMessage(connectResultMessage(result));
    void run('load', () => (nonce ? youtubeConnectionApi.complete(nonce) : youtubeConnectionApi.status()), 'Your YouTube connection could not be loaded.');
  }, [nonce, result, run]);

  const connect = () => void run('connect', async () => {
    setMessage(undefined);
    const { url } = await youtubeConnectionApi.start(Platform.OS === 'web' ? 'web' : 'native');
    if (Platform.OS === 'web') {
      // Full-page redirect; the callback returns to /account?youtube=<status>.
      globalThis.location.assign(url);
      return undefined;
    }
    const session = await WebBrowser.openAuthSessionAsync(url, YOUTUBE_APP_RETURN_URL);
    const returned = session.type === 'success' ? returnFromUrl(session.url) : {};
    if (mounted.current) setMessage(connectResultMessage(returned.result));
    if (returned.nonce) return youtubeConnectionApi.complete(returned.nonce);
    // Cancelled or dismissed: the callback may still have finished, so check either way.
    return youtubeConnectionApi.status();
  }, 'YouTube sign-in could not be started. Please try again.');

  const refresh = () => void run('refresh', () => youtubeConnectionApi.refresh(), 'YouTube could not be checked. Please try again.');

  const disconnect = () => confirmDisconnect(() => void run('disconnect', async () => {
    const next = await youtubeConnectionApi.disconnect();
    if (mounted.current) setMessage('YouTube disconnected.');
    return next;
  }, 'YouTube could not be disconnected. Please try again.'));

  const summary = connectionSummary(connection);
  const connected = connection !== undefined && connection.status !== 'NOT_CONNECTED';
  const showConnect = connection !== undefined && (!connected || summary.state === 'NEEDS_RECONNECT');

  return <View style={styles.card} accessibilityLabel="YouTube live streaming">
    <StageText variant="eyebrow" muted>YOUTUBE LIVE</StageText>
    <StageText variant="rowTitle">{connection ? summary.title : busy ? 'Checking YouTube…' : 'YouTube status unavailable'}</StageText>
    {connection ? <StageText variant="small" muted>{summary.detail}</StageText> : null}
    {connection && summary.steps.length ? <View style={styles.steps}>
      {summary.steps.map((step, index) => <StageText key={step} variant="small">{`${index + 1}. ${step}`}</StageText>)}
      {summary.helpUrl ? <Link label="How to do this on YouTube" url={summary.helpUrl} /> : null}
    </View> : null}
    {message ? <StageNotice>{message}</StageNotice> : null}
    {error ? <StageNotice danger>{error}</StageNotice> : null}

    {showConnect ? <View style={styles.consent}>
      <StageText variant="small">{CONNECT_CONSENT}</StageText>
      <StageText variant="small" muted>{TERMS_NOTE}</StageText>
    </View> : null}

    <View style={styles.actions}>
      {showConnect ? <StageButton primary title={summary.state === 'NEEDS_RECONNECT' ? 'I agree, reconnect YouTube' : 'I agree, connect YouTube'} loading={busy === 'connect'} disabled={Boolean(busy)} onPress={connect} /> : null}
      {connected ? <StageButton title="Check again" loading={busy === 'refresh'} disabled={Boolean(busy)} onPress={refresh} /> : null}
      {connected ? <StageButton title="Disconnect" loading={busy === 'disconnect'} disabled={Boolean(busy)} onPress={disconnect} /> : null}
      {connection === undefined && !busy ? <StageButton title="Try again" onPress={() => void run('load', () => youtubeConnectionApi.getMine(), 'Your YouTube connection could not be loaded.')} /> : null}
    </View>

    <View style={styles.links}>
      <Link label="YouTube Terms of Service" url={YOUTUBE_TERMS_URL} />
      <Link label="Google Privacy Policy" url={GOOGLE_PRIVACY_URL} />
      {connected ? <Link label="Google Account permissions" url={GOOGLE_PERMISSIONS_URL} /> : null}
    </View>
  </View>;
}

function Link({ label, url }: { label: string; url: string }) {
  return <Pressable accessibilityRole="link" accessibilityLabel={label} onPress={() => void Linking.openURL(url).catch(() => undefined)} hitSlop={8}>
    <StageText variant="small" style={styles.link}>{label}</StageText>
  </Pressable>;
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm, padding: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  steps: { gap: spacing.xs },
  consent: { gap: spacing.xs, padding: spacing.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.borderStrong },
  actions: { gap: spacing.sm },
  links: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  link: { color: colors.accent, textDecorationLine: 'underline' },
});
