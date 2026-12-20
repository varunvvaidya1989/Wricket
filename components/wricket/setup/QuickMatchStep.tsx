import React, { useState } from 'react';
import { Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';

import { Card } from '@/components/wricket/ui/Card';
import { Text } from '@/components/wricket/ui/Text';
import { radius, spacing } from '@/lib/theme/spacing';
import { newUuid } from '@/lib/wricket/db/ids';
import { colors } from '@/lib/wricket/presentation/design';
import { QUICK_MATCH_MIN_PLAYERS, quickMatchPhone, type QuickMatchDraft, type QuickPlayerDraft, type QuickSide, type QuickTeamDraft } from '@/lib/wricket/setup/quickMatch';

export function QuickMatchStep({ draft, onChange, disabled }: {
  draft: QuickMatchDraft;
  onChange: React.Dispatch<React.SetStateAction<QuickMatchDraft>>;
  disabled: boolean;
}) {
  const update = (side: QuickSide) => (change: (team: QuickTeamDraft) => QuickTeamDraft) =>
    onChange(current => ({ ...current, [side]: change(current[side]) }));
  return (
    <View style={{ gap: spacing.lg }}>
      <View>
        <Text variant="overline" tone="muted">Quick match</Text>
        <Text variant="h1" style={{ marginTop: 8 }}>Type the teams.{'\n'}Start playing.</Text>
        <Text variant="caption" tone="muted" style={{ marginTop: 9 }}>Add at least {QUICK_MATCH_MIN_PLAYERS} players per team.</Text>
        <Text variant="caption" tone="muted" style={{ marginTop: 9 }}>
          Players don&apos;t need an account. With a mobile number, the match is added to their SportStage stats, and new players get an account they can open with that number.
        </Text>
      </View>
      <TeamCard label="TEAM A" team={draft.a} onChange={update('a')} disabled={disabled} />
      <TeamCard label="TEAM B" team={draft.b} onChange={update('b')} disabled={disabled} />
      <Text variant="caption" tone="muted">Leave a team empty to choose one of your existing teams in the next step. Add numbers only for players who agreed to share them.</Text>
    </View>
  );
}

function TeamCard({ label, team, onChange, disabled }: {
  label: string; team: QuickTeamDraft; disabled: boolean;
  onChange: (change: (team: QuickTeamDraft) => QuickTeamDraft) => void;
}) {
  const [checkedPhones, setCheckedPhones] = useState<Set<string>>(() => new Set());
  const patchPlayer = (key: string, patch: Partial<QuickPlayerDraft>) => onChange(current => ({
    ...current, players: current.players.map(player => player.key === key ? { ...player, ...patch } : player),
  }));
  const count = team.players.filter(player => player.name.trim()).length;
  return (
    <Card>
      <View style={styles.heading}>
        <Text variant="overline" tone="muted">{label}</Text>
        <Text variant="caption" tone="muted">{count} {count === 1 ? 'player' : 'players'}</Text>
      </View>
      <TextInput
        accessibilityLabel={`${label} name`} value={team.name} editable={!disabled} maxLength={60}
        onChangeText={name => onChange(current => ({ ...current, name }))}
        placeholder="Team name" placeholderTextColor={colors.textDim} style={[styles.input, { marginVertical: spacing.sm }]}
      />
      {team.players.map((player, index) => {
        const invalidPhone = checkedPhones.has(player.key) && Boolean(player.phone.trim()) && !quickMatchPhone(player.phone);
        const phoneErrorId = `quick-match-phone-error-${player.key}`;
        const phoneErrorProps = Platform.OS === 'web'
          ? { 'aria-invalid': invalidPhone, 'aria-describedby': invalidPhone ? phoneErrorId : undefined }
          : {};
        return (
          <View key={player.key} style={styles.player}>
            <View style={styles.row}>
              <TextInput
                accessibilityLabel={`${label} player ${index + 1} name`} value={player.name} editable={!disabled} maxLength={60}
                onChangeText={name => patchPlayer(player.key, { name })} autoCapitalize="words"
                placeholder={`Player ${index + 1}`} placeholderTextColor={colors.textDim} style={[styles.input, styles.column]}
              />
              <TextInput
                {...phoneErrorProps}
                accessibilityLabel={`${label} player ${index + 1} mobile number`} value={player.phone} editable={!disabled}
                onChangeText={phone => patchPlayer(player.key, { phone })} keyboardType="phone-pad" autoComplete="off"
                onBlur={() => {
                  if (player.phone.trim()) setCheckedPhones(current => current.has(player.key) ? current : new Set(current).add(player.key));
                }}
                placeholder="Mobile number" placeholderTextColor={colors.textDim}
                style={[styles.input, styles.column, invalidPhone && styles.invalidPhone]}
              />
              <Pressable
                accessibilityRole="button" accessibilityLabel={`Remove ${label} player ${index + 1}`} disabled={disabled || team.players.length === 1}
                onPress={() => onChange(current => ({ ...current, players: current.players.filter(item => item.key !== player.key) }))}
                style={[styles.remove, team.players.length === 1 && { opacity: 0.3 }]}
              >
                <MaterialCommunityIcons name="close" size={18} color={colors.textMuted} />
              </Pressable>
            </View>
            {invalidPhone && (
              <Text nativeID={phoneErrorId} accessibilityLiveRegion="polite" variant="caption" tone="danger">
                Enter a valid 10-digit Indian mobile number.
              </Text>
            )}
          </View>
        );
      })}
      <Pressable
        accessibilityRole="button" accessibilityLabel={`Add player to ${label}`} disabled={disabled} style={styles.add}
        onPress={() => onChange(current => ({ ...current, players: [...current.players, { key: newUuid(), name: '', phone: '' }] }))}
      >
        <MaterialCommunityIcons name="plus" size={18} color={colors.accent} />
        <Text variant="bodyStrong" tone="accent">Add player</Text>
      </Pressable>
    </Card>
  );
}

const styles = StyleSheet.create({
  heading: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.sm },
  player: { gap: spacing.xs, marginBottom: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  input: {
    minHeight: 44, minWidth: 0, backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: 1,
    borderRadius: radius.md, paddingVertical: spacing.sm, paddingHorizontal: spacing.md, color: colors.text, fontSize: 15,
  },
  column: { flex: 1 },
  invalidPhone: { borderColor: colors.danger },
  remove: { width: 32, height: 44, alignItems: 'center', justifyContent: 'center' },
  add: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
});
