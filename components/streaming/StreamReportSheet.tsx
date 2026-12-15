import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';

import { Button } from '@/components/wricket/ui/Button';
import { Text } from '@/components/wricket/ui/Text';
import type { StreamReportReason, StreamSport } from '@/lib/streaming/contract';
import { streamApi } from '@/lib/streaming/streamApi';
import { colors, fonts } from '@/lib/wricket/presentation/design';

import { buildStreamReport, STREAM_REPORT_DETAILS_MAX, streamReportReasonsFor } from './streamReport';

type Phase = 'form' | 'sending' | 'sent';

/** Bottom sheet for reporting a live stream or replay to moderators. */
export function StreamReportSheet({ streamId, sport = 'CRICKET', visible, onClose }: { streamId: string; sport?: StreamSport; visible: boolean; onClose: () => void }) {
  const [reason, setReason] = useState<StreamReportReason>();
  const [details, setDetails] = useState('');
  const [phase, setPhase] = useState<Phase>('form');
  const [error, setError] = useState<string>();

  // Every opening starts with a fresh form.
  useEffect(() => {
    if (!visible) return;
    setReason(undefined);
    setDetails('');
    setPhase('form');
    setError(undefined);
  }, [visible, streamId]);

  const send = async () => {
    const report = buildStreamReport(streamId, reason, details);
    if (!report.ok) { setError(report.error); return; }
    setError(undefined);
    setPhase('sending');
    try {
      await streamApi.report(report.input);
      setPhase('sent');
    } catch (cause) {
      setPhase('form');
      setError(cause instanceof Error ? cause.message : 'Your report could not be sent. Please try again.');
    }
  };

  return <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
    <View style={styles.backdrop}>
      <Pressable style={StyleSheet.absoluteFill} accessibilityRole="button" accessibilityLabel="Close report" onPress={onClose} />
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.sheetWrap}>
        <View style={styles.sheet} accessibilityViewIsModal>
          {phase === 'sent' ? <View style={styles.done} accessibilityLiveRegion="polite">
            <Text variant="h2" accessibilityRole="header">Report sent</Text>
            <Text tone="muted">Thanks. Our moderators will review this stream.</Text>
            <Button title="Done" onPress={onClose} fullWidth style={styles.action} />
          </View> : <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
            <Text variant="h2" accessibilityRole="header">Report this stream</Text>
            <Text tone="muted">What is wrong with this video?</Text>
            <View accessibilityRole="radiogroup" accessibilityLabel="Reason" style={styles.reasons}>
              {streamReportReasonsFor(sport).map(item => {
                const selected = reason === item.reason;
                return <Pressable key={item.reason} accessibilityRole="radio" accessibilityState={{ checked: selected, disabled: phase === 'sending' }}
                  accessibilityLabel={item.label} accessibilityHint={item.detail} disabled={phase === 'sending'}
                  onPress={() => { setReason(item.reason); setError(undefined); }}
                  style={({ pressed }) => [styles.reason, selected && styles.reasonSelected, pressed && { opacity: 0.85 }]}>
                  <View style={[styles.radio, selected && styles.radioSelected]}>{selected ? <View style={styles.radioDot} /> : null}</View>
                  <View style={{ flex: 1 }}>
                    <Text variant="bodyStrong">{item.label}</Text>
                    <Text variant="caption" tone="muted">{item.detail}</Text>
                  </View>
                </Pressable>;
              })}
            </View>
            <Text variant="caption" tone="muted" nativeID="stream-report-details-label">{reason === 'OTHER' ? 'Details' : 'Details (optional)'}</Text>
            <TextInput accessibilityLabel={reason === 'OTHER' ? 'Details' : 'Details, optional'} accessibilityLabelledBy="stream-report-details-label"
              value={details} onChangeText={setDetails} editable={phase !== 'sending'} multiline maxLength={STREAM_REPORT_DETAILS_MAX}
              placeholder="Add anything that helps moderators" placeholderTextColor={colors.textDim} style={styles.input} />
            <Text variant="caption" tone="dim" style={{ textAlign: 'right' }}>{details.length}/{STREAM_REPORT_DETAILS_MAX}</Text>
            {error ? <Text tone="danger" accessibilityRole="alert">{error}</Text> : null}
            <Button title="Send report" onPress={() => void send()} loading={phase === 'sending'} disabled={!reason} fullWidth style={styles.action} />
            <Button title="Cancel" variant="ghost" onPress={onClose} disabled={phase === 'sending'} fullWidth style={styles.action} />
          </ScrollView>}
        </View>
      </KeyboardAvoidingView>
    </View>
  </Modal>;
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0, 0, 0, 0.6)' },
  sheetWrap: { width: '100%', maxWidth: 560, alignSelf: 'center' },
  sheet: { maxHeight: '90%', backgroundColor: colors.surface, borderTopLeftRadius: 18, borderTopRightRadius: 18, borderWidth: 1, borderColor: colors.border },
  content: { padding: 18, gap: 10 },
  done: { padding: 18, gap: 10 },
  reasons: { gap: 8, marginVertical: 6 },
  reason: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.bg },
  reasonSelected: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, borderColor: colors.textMuted, alignItems: 'center', justifyContent: 'center' },
  radioSelected: { borderColor: colors.accent },
  radioDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.accent },
  input: { minHeight: 88, textAlignVertical: 'top', borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.bg, color: colors.text, fontFamily: fonts.body, fontSize: 13, padding: 12 },
  action: { minHeight: 44 },
});
