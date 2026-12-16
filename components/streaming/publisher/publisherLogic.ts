import { streamVisibilitiesFor, type QualityProfileId, type StreamErrorCode, type StreamSport, type StreamVisibility } from '@/lib/streaming/contract';
import type { AllowanceStatus, PublisherEndReason, PublisherRejection } from '@/lib/streaming/publisherState';
import type { HeatLevel, NetworkKind } from '@/lib/streaming/qualitySelection';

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

/**
 * The network a connection event names, if any. The library reports
 * "network-changed(wifi)" / "network-changed(cellular)" when the phone's
 * default network switches under a live stream. Only the network kind is
 * read from the message; nothing else of it is kept.
 */
export function mapNetworkChange(message: string | undefined): Exclude<NetworkKind, 'UNKNOWN'> | undefined {
  const match = /network-changed\((wifi|cellular)\)/i.exec(message ?? '');
  if (!match) return undefined;
  return match[1].toLowerCase() === 'wifi' ? 'WIFI' : 'CELLULAR';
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

/** Whether a racquet-sport match belongs to a competition, and whether that competition is public. */
export interface SportMatchAudience {
  /** No competition: a standalone match between its players. */
  friendly: boolean;
  /** The competition's visibility is PUBLIC (false for friendlies, or when it could not be read). */
  competitionPublic: boolean;
}

/**
 * Racquet-sport default audience: never public by default (junior players and
 * consent, as for cricket tournament matches). A public competition may choose
 * PUBLIC explicitly. Always one of streamVisibilitiesFor.
 */
export function defaultSportVisibility(sport: StreamSport, audience: SportMatchAudience): StreamVisibility {
  const allowed = streamVisibilitiesFor(sport, { friendly: audience.friendly });
  const preferred: StreamVisibility = 'TOURNAMENT';
  return allowed.includes(preferred) ? preferred : allowed[0];
}

/** Audience choices for a racquet-sport match, in the order of streamVisibilitiesFor. */
export function sportVisibilityOptions(sport: StreamSport, audience: SportMatchAudience): VisibilityOption[] {
  return streamVisibilitiesFor(sport, { friendly: audience.friendly }).map((value): VisibilityOption => {
    if (value === 'PUBLIC') {
      return {
        value,
        title: 'Public',
        detail: audience.competitionPublic ? 'Anyone on SportStage; also signed-out guests once the competition is published' : 'Anyone on SportStage who can see this match',
      };
    }
    if (value === 'TOURNAMENT') {
      return audience.friendly
        ? { value, title: 'Match players', detail: 'The players in this match and the person who set it up' }
        : { value, title: 'Competition members', detail: 'Players, squads, officials and organisers in this competition' };
    }
    return { value, title: 'Followers', detail: 'People who follow these players' };
  });
}

/** Setup copy that differs by sport. Cricket keeps its original wording. */
export interface GoLiveCopy {
  intro: string;
  consentDetail: string;
}

export function goLiveCopy(sport: StreamSport): GoLiveCopy {
  if (sport === 'CRICKET') {
    return {
      intro: 'Point this phone at the ground. SportStage viewers see the video with the live score on top. Use a second phone for scoring.',
      consentDetail: "Players may include minors. Only stream with the organiser's and participants' agreement.",
    };
  }
  return {
    intro: 'Point this phone at the court. SportStage viewers see the video with the live score on top. Use a second phone for scoring.',
    consentDetail: "Players may include minors. Only stream with the organiser's, the venue's and the players' agreement, and keep other courts and bystanders out of the shot.",
  };
}

/**
 * Where "back" goes from the Go live screen when there is no history: the
 * sport's score screen for racquet sports (app/<sport>/match/[id]/score).
 * Undefined for cricket, whose screen keeps its original navigation.
 */
export function goLiveBackPath(sport: StreamSport, matchId: string): string | undefined {
  if (sport === 'CRICKET') return undefined;
  return `/${sport.toLowerCase().replace(/_/g, '-')}/match/${encodeURIComponent(matchId)}/score`;
}

/** Filming tips per sport; none for cricket (its setup screen is unchanged). */
export function framingTips(sport: StreamSport): string[] {
  if (sport === 'CRICKET') return [];
  const court = sport === 'BADMINTON' ? 'Whole court in frame, plus about 2 m above the net for high clears.' : 'Whole court in frame.';
  return [
    'Landscape, on a tripod or mount. Handheld video is hard to watch for a whole match.',
    'Raised 2–3 m, behind one baseline and centred.',
    court,
    'No digital zoom and no close-ups of players. Keep the shot on this one court.',
    'Indoor halls often have weak mobile signal: use the venue Wi-Fi if you can.',
  ];
}

/** One-line description under each quality choice. */
export function qualityDetail(id: QualityProfileId): string {
  switch (id) {
    case 'SMOOTH_60': return 'Wi-Fi only. Smoother fast rallies; needs about 6 Mbps upload and good light.';
    case 'STANDARD': return 'Good 4G or Wi-Fi';
    case 'DATA_SAVER': return 'Weak upload or limited data';
    case 'EMERGENCY': return 'Very poor network';
  }
}

/** Shown while Smooth 60 fps is selected. */
export const SMOOTH_60_NOTE = '60 fps warms the phone faster and uploads about 4 Mbps. If the phone gets warm, the connection struggles or it leaves Wi-Fi, the stream switches to Standard 720p.';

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

/** The overlay methods of the forked publisher (SportStage fork of react-native-nitro-rtmp-publisher). */
export interface OverlayMethods {
  setOverlay(path: string, x: number, y: number, width: number, height: number): void;
  clearOverlay(): void;
}

/**
 * The native view's overlay methods when this phone may burn the score into
 * the video: Android only (iOS is implemented natively but not device-tested),
 * and only with the forked library (the registry 1.0.4 build has no such methods).
 */
export function overlayMethods(os: string, view: object): OverlayMethods | undefined {
  if (os !== 'android') return undefined;
  const candidate = view as Partial<OverlayMethods>;
  if (typeof candidate.setOverlay !== 'function' || typeof candidate.clearOverlay !== 'function') return undefined;
  return {
    setOverlay: (path, x, y, width, height) => candidate.setOverlay!.call(view, path, x, y, width, height),
    clearOverlay: () => candidate.clearOverlay!.call(view),
  };
}
