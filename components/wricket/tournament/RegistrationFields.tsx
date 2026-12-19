import React from 'react';
import { Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { Text } from '@/components/wricket/ui/Text';
import { colors, fonts } from '@/lib/wricket/presentation/design';
import type { PlayerRole } from '@/lib/wricket/domain/types';
import { PLAYING_ROLE_LABELS } from '@/lib/supabase/tournamentRegistrationApi';

export function Input({ label, ...props }: React.ComponentProps<typeof TextInput> & { label: string }) {
  return <View style={{ gap: 7 }}><Text variant="overline" tone="muted">{label}</Text><TextInput {...props} accessibilityLabel={label} placeholderTextColor={colors.textDim} style={[styles.input, props.multiline && { minHeight: 88, textAlignVertical: 'top' }]} /></View>;
}
export function RolePicker<T extends PlayerRole | 'ALL'>({ value, onChange, all, disabled }: { value: T; onChange: (value: T) => void; all?: boolean; disabled?: boolean }) {
  const items: (PlayerRole | 'ALL')[] = [...(all ? ['ALL' as const] : []), 'BAT', 'BOWL', 'AR', 'WK'];
  return <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityRole="radiogroup" accessibilityLabel={all ? 'Filter registered players' : 'Playing role'} contentContainerStyle={{ gap: 7 }}>
    {items.map(item => <Pressable key={item} accessibilityRole="radio" accessibilityLabel={item === 'ALL' ? 'All roles' : PLAYING_ROLE_LABELS[item]} aria-checked={value === item} accessibilityState={{ checked: value === item, disabled }} disabled={disabled} onPress={() => onChange(item as T)} style={{ minHeight: 44, padding: 10, borderRadius: 9, borderWidth: 1, borderColor: value === item ? colors.accent : colors.border, backgroundColor: value === item ? colors.accentMuted : colors.surface }}><Text variant="caption" tone={value === item ? 'accent' : 'muted'}>{item === 'ALL' ? 'All roles' : PLAYING_ROLE_LABELS[item]}</Text></Pressable>)}
  </ScrollView>;
}
const styles = StyleSheet.create({
  input: { backgroundColor: colors.surface, color: colors.text, fontFamily: fonts.body, fontSize: 12, minHeight: 44, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: 9, padding: 11 },
});
