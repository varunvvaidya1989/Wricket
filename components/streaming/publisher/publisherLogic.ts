import type { StreamVisibility } from '@/lib/streaming/contract';
import type { HeatLevel } from '@/lib/streaming/qualitySelection';

import type { PublisherEvent } from './types';

/**
 * Pure helpers for the streaming phone. No React Native imports, so they run
 * in Vitest and on every platform.
 */

/** RTMPS ingest URL + stream key → the single URL the publisher connects to. */
export function joinIngestUrl(rtmpsUrl: string, streamKey: string): string {
  const base = rtmpsUrl.trim();
  const key = streamKey.trim();
  if (!/^rtmps:\/\//i.test(base)) throw new Error('Live video ingest must use RTMPS.');
  if (!key) throw new Error('Live video stream key is missing.');
  return `${base.replace(/\/+$/, '')}/${key.replace(/^\/+/, '')}`;
}

/** Events the native library reports (react-native-nitro-rtmp-publisher). */
export type NativeConnectionEvent =
  | 'connectionStarted'
  | 'connectionSuccess'
  | 'connectionFailed'
  | 'disconnect'
  | 'reconnecting'
  | 'authError'
  | 'authSuccess';

/**
 * Map a native connection event to the wrapper's event. The native message is
 * never passed through: it can echo the ingest URL, which contains the key.
 */
export function mapConnectionEvent(event: NativeConnectionEvent): PublisherEvent | null {
  switch (event) {
    case 'connectionSuccess':
      return { type: 'connected' };
    case 'reconnecting':
      return { type: 'disconnected', willRetry: true };
    case 'disconnect':
    case 'connectionFailed':
      return { type: 'disconnected', willRetry: false };
    case 'authError':
      return { type: 'error', code: 'AUTH', message: 'The live video server refused this phone. End and start the stream again.' };
    case 'connectionStarted':
    case 'authSuccess':
      return null;
  }
}

export type NativeThermalStatus = 'none' | 'light' | 'moderate' | 'severe' | 'critical' | 'emergency' | 'shutdown';

export function mapThermal(status: NativeThermalStatus): HeatLevel {
  if (status === 'none' || status === 'light') return 'NORMAL';
  if (status === 'moderate') return 'WARM';
  return 'HOT';
}

/** Default audience: tournament members for tournament matches (minors, consent). */
export function defaultVisibility(tournamentId: string | null | undefined): StreamVisibility {
  return tournamentId ? 'TOURNAMENT' : 'PUBLIC';
}

export interface VisibilityOption { value: StreamVisibility; title: string; detail: string }

export function visibilityOptions(isTournamentMatch: boolean): VisibilityOption[] {
  const options: VisibilityOption[] = [
    { value: 'TOURNAMENT', title: 'Tournament members', detail: 'Players, teams and organisers in this tournament' },
    { value: 'FOLLOWERS', title: 'Followers', detail: 'People who follow these teams' },
    { value: 'PUBLIC', title: 'Public', detail: 'Anyone with SportStage' },
  ];
  return isTournamentMatch ? options : options.filter(option => option.value !== 'TOURNAMENT');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Only cloud (synced) matches can have a stream; local-only matches cannot. */
export function isCloudMatchId(value: string | undefined): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** 0:42, 12:05, 1:02:09 */
export function formatClock(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3_600);
  const m = Math.floor((seconds % 3_600) / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function formatBitrate(bps: number | undefined): string {
  if (bps === undefined || !Number.isFinite(bps)) return '—';
  return bps >= 1_000_000 ? `${(bps / 1_000_000).toFixed(1)} Mbps` : `${Math.round(bps / 1_000)} kbps`;
}
