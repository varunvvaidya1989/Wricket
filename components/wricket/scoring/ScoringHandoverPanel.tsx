import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import React, { useEffect, useRef, useState } from 'react';
import { Alert, Platform, StyleSheet, View } from 'react-native';

import { Button } from '@/components/wricket/ui/Button';
import { Text } from '@/components/wricket/ui/Text';
import { handoverCopy, secondsUntilFree, type ScoringLeaseBlock } from '@/lib/supabase/scoringHandover';
import { spacing } from '@/lib/theme/spacing';
import { colors } from '@/lib/wricket/presentation/design';

interface Props {
  block: ScoringLeaseBlock;
  /** Deliveries on this phone that never reached the server. */
  pendingHere: number;
  onTakeOver: () => Promise<void>;
  /** Try to start scoring normally (the other device may have stopped). */
  onRetry: () => void;
  onWatchLive: () => void;
  onBack: () => void;
}

function confirm(title: string, body: string, action: string, onConfirm: () => void) {
  if (Platform.OS === 'web') {
    if (globalThis.confirm(`${title}\n\n${body}`)) onConfirm();
    return;
  }
  Alert.alert(title, body, [
    { text: 'Cancel', style: 'cancel' },
    { text: action, style: 'destructive', onPress: onConfirm },
  ]);
}

/**
 * Shown instead of the scoring controls when another device holds this match,
 * or took it after this phone scored. Lets the scorer wait (with a countdown
 * that retries on its own), take over, or watch the live score.
 */
export function ScoringHandoverPanel({ block, pendingHere, onTakeOver, onRetry, onWatchLive, onBack }: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retried = useRef(false);

  const remaining = secondsUntilFree(block, now);
  const counting = block.kind === 'HELD' && remaining > 0;

  useEffect(() => {
    retried.current = false;
    setNow(Date.now());
  }, [block]);

  useEffect(() => {
    if (!counting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [counting]);

  // When the other device's lease runs out, try once on our own.
  useEffect(() => {
    if (block.kind !== 'HELD' || !block.expiresAt || remaining > 0 || retried.current || busy) return;
    retried.current = true;
    onRetry();
  }, [block, busy, onRetry, remaining]);

  const copy = handoverCopy(block, now, pendingHere);
  const takeOver = () => confirm(copy.confirmTitle, copy.confirmBody, copy.takeOverLabel, () => {
    setBusy(true);
    setError(null);
    onTakeOver()
      .catch(cause => setError(cause instanceof Error ? cause.message : 'Could not take over scoring. Please try again.'))
      .finally(() => setBusy(false));
  });

  return (
    <View style={styles.root}>
      <MaterialCommunityIcons
        name={block.kind === 'MOVED' ? 'cellphone-arrow-down' : 'cellphone-lock'}
        size={42}
        color={colors.gold}
        accessibilityElementsHidden
        importantForAccessibility="no"
      />
      <Text variant="h3" style={styles.center} accessibilityRole="header">{copy.title}</Text>
      <Text tone="muted" style={styles.center}>{copy.body}</Text>
      {copy.note ? (
        <Text style={[styles.center, styles.note]} accessibilityLiveRegion={counting ? 'none' : 'polite'}>{copy.note}</Text>
      ) : null}
      {error ? <Text tone="danger" style={styles.center} accessibilityRole="alert">{error}</Text> : null}
      <View style={styles.actions}>
        <Button title={copy.takeOverLabel} loading={busy} onPress={takeOver} />
        {block.kind === 'HELD' ? (
          <Button title="Try again" variant="secondary" disabled={busy} onPress={onRetry} />
        ) : null}
        <Button title="Watch live score" variant="secondary" disabled={busy} onPress={onWatchLive} />
        <Button title="Go back" variant="ghost" disabled={busy} onPress={onBack} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: spacing.md, padding: spacing.lg },
  center: { textAlign: 'center', maxWidth: 420 },
  note: { color: colors.gold },
  actions: { width: '100%', maxWidth: 320, gap: spacing.sm, marginTop: spacing.sm },
});
