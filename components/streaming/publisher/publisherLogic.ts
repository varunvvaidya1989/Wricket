import type { StreamErrorCode, StreamVisibility } from '@/lib/streaming/contract';
import type { AllowanceStatus, PublisherEndReason, PublisherRejection } from '@/lib/streaming/publisherState';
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

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Start of the next calendar month, UTC: when the allowance resets (contract: calendar month, UTC). */
export function nextAllowanceReset(now: number): Date {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

/** "1 January" from the server's periodEndsAt, or the next month start when it is missing or invalid. */
export function formatResetDate(periodEndsAt: string | undefined, now: number): string {
  const parsed = periodEndsAt ? Date.parse(periodEndsAt) : Number.NaN;
  const date = Number.isFinite(parsed) ? new Date(parsed) : nextAllowanceReset(now);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

export function budgetExceededMessage(periodEndsAt: string | undefined, now: number): string {
  return `This account has used its streaming minutes for this month. They reset on ${formatResetDate(periodEndsAt, now)}.`;
}

export const RATE_LIMITED_MESSAGE = 'Too many streams started in the last hour. Try again later.';

export interface StreamFailure { error: string; reason?: PublisherRejection }

/**
 * A failed create/credentials call → the publisher's FAIL action fields.
 * Spend-control refusals get their own reason and copy; anything else keeps
 * the server's safe message (or a generic one).
 */
export function describeStreamFailure(
  code: StreamErrorCode | 'UNKNOWN' | undefined,
  message: string | undefined,
  periodEndsAt: string | undefined,
  now: number,
): StreamFailure {
  if (code === 'MINUTES_BUDGET_EXCEEDED') return { error: budgetExceededMessage(periodEndsAt, now), reason: 'MINUTES_BUDGET_EXCEEDED' };
  if (code === 'RATE_LIMITED') return { error: RATE_LIMITED_MESSAGE, reason: 'RATE_LIMITED' };
  return { error: message ?? 'Live video is unavailable. Please try again.' };
}

/** Overline for the failure card on the setup screen. */
export function failureTitle(reason: PublisherEndReason | undefined, wasLive: boolean): string {
  if (reason === 'MINUTES_BUDGET_EXCEEDED') return 'NO STREAMING MINUTES LEFT';
  if (reason === 'RATE_LIMITED') return 'TRY AGAIN LATER';
  return wasLive ? 'STREAM STOPPED' : 'COULD NOT START';
}

/** "42 min left this month" for the on-air top bar. */
export function allowanceLabel(status: AllowanceStatus): string {
  return `${status.minutesLeft} min left this month`;
}

/** Gold banner text when the allowance is low or spent; undefined otherwise. */
export function allowanceWarning(status: AllowanceStatus | undefined): string | undefined {
  if (!status?.low) return undefined;
  if (!status.exhausted) return `Only ${status.minutesLeft} min of streaming left this month.`;
  return status.graceMinutesLeft > 0
    ? `This month's streaming minutes are used up. The stream stops in about ${status.graceMinutesLeft} min.`
    : "This month's streaming minutes are used up. The stream will stop shortly.";
}

export interface EndedCopy { overline: string; detail?: string }

/** Ended summary heading and explanation for each way a stream can end. */
export function endedCopy(reason: PublisherEndReason | undefined, periodEndsAt: string | undefined, now: number): EndedCopy {
  switch (reason) {
    case 'MAX_DURATION':
      return { overline: 'TIME LIMIT REACHED' };
    case 'ALLOWANCE_EXHAUSTED':
      return {
        overline: 'STREAMING MINUTES USED UP',
        detail: `SportStage stopped the stream because this account has used its streaming minutes for this month. They reset on ${formatResetDate(periodEndsAt, now)}.`,
      };
    case 'ADMIN_ENDED':
      return { overline: 'STOPPED BY SPORTSTAGE', detail: 'A SportStage moderator stopped this stream. This phone has stopped streaming.' };
    case 'ORGANISER_ENDED':
      return { overline: 'ENDED BY THE ORGANISER', detail: 'The stream was ended from another device by the organiser or a scorer. This phone has stopped streaming.' };
    case 'SERVER_ENDED':
      return {
        overline: 'ENDED BY THE SERVER',
        detail: 'SportStage ended this stream on the server, for example because it reached the time limit or the connection was lost for too long. This phone has stopped streaming.',
      };
    default:
      return { overline: 'STREAM ENDED' };
  }
}
