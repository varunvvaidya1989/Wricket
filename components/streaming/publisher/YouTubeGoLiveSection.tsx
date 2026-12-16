import React from 'react';
import { Linking, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/wricket/ui/Button';
import { Card } from '@/components/wricket/ui/Card';
import { DesignIcon } from '@/components/wricket/ui/DesignIcon';
import { Text } from '@/components/wricket/ui/Text';
import { colors } from '@/lib/wricket/presentation/design';

import {
  LATENCY_OPTIONS,
  MADE_FOR_KIDS_HELP,
  MADE_FOR_KIDS_HELP_URL,
  YOUTUBE_PUBLIC_CONSENT,
  youtubeEnabled,
  type YouTubeChoice,
  type YouTubeDestination,
} from './youtubeGoLive';

/**
 * "Stream to YouTube" on the Go live setup screen, shown only for a PUBLIC
 * audience (requirements Y4). Blocked channels get an explanation and a
 * members-only alternative instead of the choice.
 */
export function YouTubeGoLiveSection({ destination, choice, onChange, onMembersOnly }: {
  destination: YouTubeDestination;
  choice: YouTubeChoice;
  onChange: (choice: YouTubeChoice) => void;
  /** Switch the audience to members only; undefined when the match has no such audience. */
  onMembersOnly?: () => void;
}) {
  // Server switch off (or unknown): no YouTube choice at all.
  if (destination.kind === 'OFF') return null;
  if (destination.kind === 'BLOCKED') {
    return <View style={styles.section}>
      <Text variant="overline" tone="muted">YouTube</Text>
      <Card style={styles.blocked}>
        <Text variant="bodyStrong">{destination.title}</Text>
        <Text variant="caption" tone="muted" style={{ marginTop: 6 }}>{destination.detail}</Text>
        {onMembersOnly ? <View style={{ marginTop: 12 }}><Button title="Stream to members only" variant="secondary" onPress={onMembersOnly} /></View> : null}
      </Card>
    </View>;
  }

  const set = (patch: Partial<YouTubeChoice>) => onChange({ ...choice, ...patch });
  const enabled = youtubeEnabled(choice, destination);
  return <View style={styles.section}>
    <Text variant="overline" tone="muted">YouTube</Text>
    <Checkbox
      checked={enabled}
      title="Stream to YouTube"
      detail={`${destination.title}. ${destination.detail}`}
      onPress={() => set({ enabled: !enabled })}
    />
    {!enabled ? <Text variant="caption" tone="muted">The stream stays on SportStage only, for anyone on SportStage.</Text> : <>
      <Text variant="bodyStrong" style={{ marginTop: 4 }}>Is this video made for kids?</Text>
      <Radio title="No, it's not made for kids" selected={choice.madeForKids === false} onPress={() => set({ madeForKids: false })} />
      <Radio title="Yes, it's made for kids" selected={choice.madeForKids === true} onPress={() => set({ madeForKids: true })} />
      <Text variant="caption" tone="muted">{MADE_FOR_KIDS_HELP}</Text>
      <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(MADE_FOR_KIDS_HELP_URL).catch(() => undefined)} hitSlop={8}>
        <Text variant="caption" style={styles.link}>YouTube: what counts as made for kids</Text>
      </Pressable>

      <Text variant="bodyStrong" style={{ marginTop: 4 }}>Delay for viewers</Text>
      {LATENCY_OPTIONS.map(option => <Radio key={option.value} title={option.title} detail={option.detail} selected={choice.latency === option.value} onPress={() => set({ latency: option.value })} />)}

      <Checkbox checked={choice.consent} title="The video will be public on YouTube" detail={YOUTUBE_PUBLIC_CONSENT} onPress={() => set({ consent: !choice.consent })} />
    </>}
  </View>;
}

function Checkbox({ checked, title, detail, onPress }: { checked: boolean; title: string; detail: string; onPress: () => void }) {
  return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked }} accessibilityLabel={title} onPress={onPress} style={[styles.option, checked && styles.optionOn]}>
    <View style={[styles.box, checked && styles.boxOn]}>{checked ? <DesignIcon name="check" size={14} color={colors.accentInk} /> : null}</View>
    <View style={{ flex: 1 }}>
      <Text variant="bodyStrong">{title}</Text>
      <Text variant="caption" tone="muted" style={{ marginTop: 4 }}>{detail}</Text>
    </View>
  </Pressable>;
}

function Radio({ title, detail, selected, onPress }: { title: string; detail?: string; selected: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="radio" accessibilityLabel={title} accessibilityState={{ checked: selected }} onPress={onPress} style={[styles.option, selected && styles.optionOn]}>
    <View style={{ flex: 1 }}>
      <Text variant="bodyStrong">{title}</Text>
      {detail ? <Text variant="caption" tone="muted" style={{ marginTop: 2 }}>{detail}</Text> : null}
    </View>
    {selected ? <DesignIcon name="check" color={colors.accent} /> : null}
  </Pressable>;
}

const styles = StyleSheet.create({
  section: { gap: 8 },
  blocked: { borderColor: colors.gold },
  option: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 13, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: 10, backgroundColor: colors.surface },
  optionOn: { borderColor: colors.accent, backgroundColor: colors.accentMuted },
  box: { width: 22, height: 22, borderRadius: 6, borderWidth: 1, borderColor: colors.borderStrong, alignItems: 'center', justifyContent: 'center' },
  boxOn: { backgroundColor: colors.accent, borderColor: colors.accent },
  link: { color: colors.accent, textDecorationLine: 'underline' },
});
