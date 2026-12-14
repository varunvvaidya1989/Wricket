import DateTimePicker from '@react-native-community/datetimepicker';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { Text } from '@/components/wricket/ui/Text';
import { radius, spacing } from '@/lib/theme/spacing';
import { colors } from '@/lib/wricket/presentation/design';

/** Date and time input for match scheduling. The value is an ISO timestamp. */
export function MatchDateTimePicker({ value, onChange, accessibilityLabel = 'Match date and time' }: {
  value: string;
  onChange: (value: string) => void;
  accessibilityLabel?: string;
}) {
  const date = Number.isFinite(Date.parse(value)) ? new Date(value) : new Date();
  const [mode, setMode] = useState<'date' | 'time'>();
  const update = (next?: Date) => {
    if (Platform.OS !== 'ios') setMode(undefined);
    if (next) onChange(next.toISOString());
  };
  if (Platform.OS === 'web') {
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
      .toISOString().slice(0, 16);
    return (
      <TextInput
        accessibilityLabel={accessibilityLabel}
        value={local}
        onChangeText={text => {
          const next = new Date(text);
          if (Number.isFinite(next.getTime())) onChange(next.toISOString());
        }}
        style={styles.input}
        // React Native Web forwards this to the HTML input.
        {...({ type: 'datetime-local' } as object)}
      />
    );
  }
  return (
    <View>
      <View style={styles.dateTimeRow}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${accessibilityLabel}: date`} style={styles.dateTimeButton} onPress={() => setMode('date')}>
          <MaterialCommunityIcons name="calendar" size={20} color={colors.accent} />
          <Text variant="bodyStrong">{date.toLocaleDateString()}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={`${accessibilityLabel}: time`} style={styles.dateTimeButton} onPress={() => setMode('time')}>
          <MaterialCommunityIcons name="clock-outline" size={20} color={colors.accent} />
          <Text variant="bodyStrong">{date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</Text>
        </Pressable>
      </View>
      {mode && (
        <DateTimePicker
          value={date}
          mode={mode}
          display={Platform.OS === 'ios' ? 'spinner' : 'default'}
          onChange={(_, next) => update(next)}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  input: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    color: colors.text,
    fontSize: 15,
  },
  dateTimeRow: { flexDirection: 'row', gap: spacing.sm },
  dateTimeButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.md,
    padding: spacing.md,
  },
});
