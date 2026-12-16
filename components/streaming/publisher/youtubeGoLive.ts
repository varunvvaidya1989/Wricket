import type {
  CreateStreamRequest,
  MatchStream,
  StreamProvider,
  StreamSport,
  StreamVisibility,
  YouTubeConnection,
  YouTubeLatency,
} from '@/lib/streaming/contract';
import { connectionState } from '@/components/streaming/youtube/youtubeConnect';

import type { VisibilityOption } from './publisherLogic';

/**
 * Pure helpers for the "Stream to YouTube" part of Go live (requirements Y4).
 * PUBLIC audiences may stream to YouTube; every other audience (and every
 * request without the choice) stays on Cloudflare exactly as before.
 */

/**
 * OFF: YouTube delivery is not offered (server switch off, or unknown).
 * SPORTSTAGE with `defaultOn: false`: the streamer's channel is not ready and
 * the SportStage channel cannot take a stream now.
 */
export type YouTubeDestinationKind = 'ORGANISER' | 'SPORTSTAGE' | 'BLOCKED' | 'OFF';

export interface YouTubeDestination {
  kind: YouTubeDestinationKind;
  title: string;
  detail: string;
  /** Whether "Stream to YouTube" starts switched on. */
  defaultOn: boolean;
}

/** SportStage channel can't take a stream: say so, keep Cloudflare unless the streamer opts in. */
export const SPORTSTAGE_CHANNEL_UNAVAILABLE = "The SportStage YouTube channel is unavailable right now, so this stream stays on SportStage. Turn this on only if the match organiser's own channel is ready; otherwise YouTube will refuse it.";

/**
 * Where a YouTube stream is expected to go, from the streamer's own
 * connection. The server makes the final choice (the match organiser's
 * channel when it is ready, else the SportStage channel) and may refuse.
 * A blocked channel never falls back (YouTube treats that as circumvention).
 */
export function youtubeDestination(connection: YouTubeConnection | undefined): YouTubeDestination {
  // Missing = not available: older servers, a failed status call or loading.
  if (connection?.serviceAvailable !== true) {
    return { kind: 'OFF', title: 'YouTube streaming is not available', detail: '', defaultOn: false };
  }
  const state = connectionState(connection);
  if (state === 'BLOCKED') {
    return {
      kind: 'BLOCKED',
      defaultOn: false,
      title: 'YouTube streaming is unavailable',
      detail: 'YouTube has restricted live streaming on your channel, so SportStage cannot stream this match to YouTube on any channel. You can stream it to members only on SportStage instead.',
    };
  }
  if (state === 'READY') {
    return {
      kind: 'ORGANISER',
      defaultOn: true,
      title: `Your channel: ${connection?.channelTitle ?? 'your YouTube channel'}`,
      detail: 'Used when you organise this match. Otherwise the organiser\'s channel, or the SportStage YouTube channel, carries it.',
    };
  }
  const reason = state === 'NOT_CONNECTED'
    ? 'Connect your own channel in Account & privacy to stream there.'
    : state === 'NEEDS_RECONNECT'
      ? 'Reconnect your channel in Account & privacy to stream there.'
      : state === 'EMBED_NOT_READY'
        ? 'Your channel cannot show live video inside SportStage until YouTube advanced features are on (see Account & privacy).'
        : 'Your channel cannot go live yet (see Account & privacy).';
  if (connection.fallbackAvailable !== true) {
    return { kind: 'SPORTSTAGE', title: 'SportStage YouTube channel unavailable', detail: `${SPORTSTAGE_CHANNEL_UNAVAILABLE} ${reason}`, defaultOn: false };
  }
  return { kind: 'SPORTSTAGE', title: 'SportStage YouTube channel', detail: reason, defaultOn: true };
}

/** Whether the "Stream to YouTube" choice is offered for this audience and destination. */
export function youtubeOffered(visibility: StreamVisibility, destination: YouTubeDestination): boolean {
  return visibility === 'PUBLIC' && destination.kind !== 'BLOCKED' && destination.kind !== 'OFF';
}

/** The members-only audience to offer instead of a refused YouTube stream, if the match has one. */
export function membersOnlyVisibility(options: readonly VisibilityOption[] | undefined): StreamVisibility | undefined {
  return options?.find(option => option.value === 'TOURNAMENT')?.value
    ?? options?.find(option => option.value !== 'PUBLIC')?.value;
}

export interface YouTubeChoice {
  /** The streamer's explicit choice; undefined = the destination's default (`defaultOn`). */
  enabled?: boolean;
  /** Required before going live on YouTube; undefined until the streamer answers. */
  madeForKids?: boolean;
  latency: Extract<YouTubeLatency, 'low' | 'ultraLow'>;
  /** "Public on YouTube, stays there" acknowledged. */
  consent: boolean;
}

export const DEFAULT_YOUTUBE_CHOICE: YouTubeChoice = { latency: 'low', consent: false };

/** Whether "Stream to YouTube" is on: the streamer's choice, else the destination default. */
export function youtubeEnabled(choice: YouTubeChoice, destination: YouTubeDestination): boolean {
  return choice.enabled ?? destination.defaultOn;
}

/** The provider this setup asks for. */
export function requestedProvider(visibility: StreamVisibility, choice: YouTubeChoice, destination: YouTubeDestination): StreamProvider {
  return youtubeEnabled(choice, destination) && youtubeOffered(visibility, destination) ? 'YOUTUBE' : 'CLOUDFLARE';
}

/** Why the streamer cannot continue yet with YouTube on, or undefined when they can. */
export function youtubeSetupMissing(provider: StreamProvider, choice: YouTubeChoice): string | undefined {
  if (provider !== 'YOUTUBE') return undefined;
  if (choice.madeForKids === undefined) return 'Answer whether this stream is made for kids.';
  if (!choice.consent) return 'Confirm that the video will be public on YouTube.';
  return undefined;
}

/**
 * stream-create body. Without YouTube the request is exactly as before
 * (cricket omits sport, so older servers keep working).
 */
export function buildCreateRequest(input: {
  matchId: string;
  sport: StreamSport;
  visibility: StreamVisibility;
  provider: StreamProvider;
  choice: YouTubeChoice;
  /** The phone draws the score into the video (phase 2). Omitted from the body when false. */
  burnedInScore?: boolean;
}): CreateStreamRequest {
  const plain: CreateStreamRequest = input.sport === 'CRICKET'
    ? { matchId: input.matchId, visibility: input.visibility }
    : { matchId: input.matchId, visibility: input.visibility, sport: input.sport };
  const base: CreateStreamRequest = input.burnedInScore === true ? { ...plain, burnedInScore: true } : plain;
  if (input.provider !== 'YOUTUBE' || input.visibility !== 'PUBLIC') return base;
  if (input.choice.madeForKids === undefined) throw new Error('madeForKids is required for YouTube streams.');
  return { ...base, provider: 'YOUTUBE', madeForKids: input.choice.madeForKids, latency: input.choice.latency };
}

/** The provider the server actually used (older rows / servers: CLOUDFLARE). */
export function createdProvider(stream: Pick<MatchStream, 'provider'>): StreamProvider {
  return stream.provider ?? 'CLOUDFLARE';
}

/** One line for the streaming phone once YouTube has created the broadcast. */
export function youtubeLiveNotice(stream: Pick<MatchStream, 'provider' | 'youtube'>): string | undefined {
  if (stream.provider !== 'YOUTUBE' || !stream.youtube) return undefined;
  const channel = stream.youtube.channelKind === 'ORGANISER'
    ? `your channel${stream.youtube.channelTitle ? ` "${stream.youtube.channelTitle}"` : ''}`
    : 'the SportStage YouTube channel';
  return `Streaming to YouTube on ${channel}. The video is public there.`;
}

export const MADE_FOR_KIDS_HELP = 'Choose Yes only if the video is made for children, for example a junior or school event aimed at a young audience. A match that just has young players in it, watched mainly by families and adults, is usually not made for kids. YouTube turns off comments and personalised ads on videos made for kids, and this cannot be changed after the stream starts. If you are unsure, read YouTube\'s guidance.';

export const MADE_FOR_KIDS_HELP_URL = 'https://support.google.com/youtube/answer/9528076';

export const LATENCY_OPTIONS: readonly { value: YouTubeChoice['latency']; title: string; detail: string }[] = [
  { value: 'low', title: 'Low delay', detail: 'About 10 seconds behind. Smoothest on mobile data.' },
  { value: 'ultraLow', title: 'Ultra-low delay', detail: 'About 5 seconds behind. Needs a strong connection; viewers may see more buffering.' },
];

export const YOUTUBE_PUBLIC_CONSENT = 'I understand SportStage will create a public live video on YouTube for this match, titled with the teams and the competition. Anyone can watch it on YouTube, and the recording stays there after the match (the channel owner can remove it in YouTube Studio).';

export const YOUTUBE_ENCODER_NOTE = 'YouTube needs at least 3 Mbps for 720p. Data saver and Emergency still work as fallbacks, but YouTube may warn about stream health.';
