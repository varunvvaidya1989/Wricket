import React, { useEffect, useState } from 'react';
import { Image, Pressable, StyleSheet, View } from 'react-native';

import { Text } from '@/components/wricket/ui/Text';
import { DesignIcon } from '@/components/wricket/ui/DesignIcon';
import { StatusBadge } from '@/components/wricket/ui/StatusBadge';
import { TournamentLogo } from '@/components/wricket/tournament/TournamentLogo';
import { colors } from '@/lib/wricket/presentation/design';
import { iconPaths } from '@/lib/wricket/presentation/icons';
import { FORMAT_LABEL, type Tournament } from '@/lib/wricket/domain/types';

export interface TournamentHeroStat {
  label: string;
  value: string;
}

/** Short venue label: the first meaningful part of a full postal address. */
export function shortVenue(location?: string): string | undefined {
  const parts = location?.split(',').map(part => part.trim()).filter(Boolean) ?? [];
  if (!parts.length) return undefined;
  // Addresses often start with a door or plot number; prefer the first named place.
  const named = parts.find(part => /[a-z]{3,}/i.test(part) && !/^(m\/s|plot|shop|flat)\b/i.test(part));
  return named ?? parts[0];
}

/** Banner (or pitch-stripe fallback) with logo, status, name and key numbers. */
export function TournamentHero({ tournament, dateLabel, stats, onAbout }: {
  tournament: Tournament;
  dateLabel: string;
  stats: TournamentHeroStat[];
  onAbout?: () => void;
}) {
  const banner = tournament.bannerUrl ?? tournament.bannerLocalUri;
  const logo = tournament.logoUrl ?? tournament.logoLocalUri;
  const [bannerFailed, setBannerFailed] = useState(false);
  useEffect(() => setBannerFailed(false), [banner]);
  const venue = shortVenue(tournament.location);

  return <View style={styles.root}>
    <View style={styles.banner}>
      {banner && !bannerFailed
        ? <Image source={{ uri: banner }} resizeMode="cover" style={StyleSheet.absoluteFill} onError={() => setBannerFailed(true)} />
        : <PitchPattern />}
      <View style={styles.bannerShade} />
      <View style={styles.statusPill}><StatusBadge kind="tournament" status={tournament.status} /></View>
    </View>
    <View style={styles.body}>
      <TournamentLogo name={tournament.name} uri={logo} size={68} style={styles.logo} />
      <Text variant="h1" style={styles.name} numberOfLines={2}>{tournament.name}</Text>
      <View style={styles.metaRow}>
        <MetaChip icon="calendar" label={dateLabel} />
        <MetaChip icon="ball" label={`${FORMAT_LABEL[tournament.format]} · ${tournament.oversPerMatch} ov`} />
        {venue ? <MetaChip icon="pin" label={venue} /> : null}
      </View>
      {stats.length ? <View style={styles.stats}>
        {stats.map((stat, index) => <View key={stat.label} style={[styles.stat, index > 0 && styles.statDivider]}>
          <Text variant="scoreMd" style={styles.statValue}>{stat.value}</Text>
          <Text variant="overline" tone="dim">{stat.label}</Text>
        </View>)}
      </View> : null}
      {onAbout ? <Pressable accessibilityRole="button" accessibilityLabel="About" onPress={onAbout}
        style={({ pressed }) => [styles.about, pressed && { opacity: 0.75 }]}>
        <DesignIcon name="info" size={15} color={colors.accent} />
        <Text variant="caption" tone="accent" style={{ flex: 1 }}>Venue, format and organiser</Text>
        <DesignIcon name="arrow" size={15} color={colors.accent} />
      </Pressable> : null}
    </View>
  </View>;
}

function MetaChip({ icon, label }: { icon: keyof typeof iconPaths; label: string }) {
  return <View style={styles.chip}>
    <DesignIcon name={icon} size={12} color={colors.textMuted} />
    <Text variant="caption" tone="muted" numberOfLines={1} style={styles.chipLabel}>{label}</Text>
  </View>;
}

/** Mown-pitch stripes with a crease, used when the organiser has not uploaded a banner. */
export function PitchPattern() {
  return <View style={[StyleSheet.absoluteFill, styles.pitch]} accessible={false}>
    {Array.from({ length: 7 }, (_, index) => <View key={index} style={[styles.stripe, index % 2 === 1 && styles.stripeAlt]} />)}
    <View style={styles.crease} />
    <View style={styles.creaseInner} />
  </View>;
}

const styles = StyleSheet.create({
  root: { borderRadius: 22, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, overflow: 'hidden' },
  banner: { height: 118, backgroundColor: '#14251a', overflow: 'hidden' },
  bannerShade: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(8, 12, 10, 0.28)', borderBottomWidth: 46, borderBottomColor: 'rgba(21, 28, 24, 0.55)' },
  statusPill: { position: 'absolute', top: 12, right: 12, borderRadius: 7, backgroundColor: 'rgba(11, 16, 14, 0.82)' },
  pitch: { flexDirection: 'row', backgroundColor: '#17301d' },
  stripe: { flex: 1, backgroundColor: '#18321e' },
  stripeAlt: { backgroundColor: '#1d3b23' },
  crease: { position: 'absolute', top: 0, bottom: 0, left: '62%', width: 2, backgroundColor: 'rgba(240, 244, 239, 0.16)' },
  creaseInner: { position: 'absolute', top: 30, bottom: 30, left: '70%', width: 2, backgroundColor: 'rgba(240, 244, 239, 0.1)' },
  body: { paddingHorizontal: 16, paddingBottom: 16 },
  logo: { marginTop: -38, borderWidth: 3, borderColor: colors.surface, backgroundColor: colors.surfaceElevated },
  name: { marginTop: 12 },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  chip: { maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999, backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border },
  chipLabel: { flexShrink: 1, fontSize: 10, lineHeight: 15 },
  stats: { flexDirection: 'row', marginTop: 16, paddingVertical: 12, borderRadius: 14, backgroundColor: colors.bg, borderWidth: 1, borderColor: colors.border },
  stat: { flex: 1, alignItems: 'center', gap: 2 },
  statDivider: { borderLeftWidth: 1, borderLeftColor: colors.border },
  statValue: { color: colors.text, fontSize: 20, lineHeight: 26 },
  about: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, marginTop: 12, paddingHorizontal: 12, borderRadius: 12, backgroundColor: colors.accentMuted },
});
