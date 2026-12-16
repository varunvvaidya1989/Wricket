import { getSupabaseClient } from '@/lib/supabase/client';

import {
  STREAM_FUNCTIONS,
  type CreateStreamRequest,
  type CreateStreamResponse,
  type EndStreamResponse,
  type MatchStream,
  type StreamCredentialsResponse,
  type StreamEndReason,
  type StreamErrorCode,
  type StreamPlaybackRequest,
  type StreamUsage,
  type StreamPlaybackResponse,
  type StreamReportInput,
  type StreamSport,
} from './contract';

/** Client for the live video backend. Shapes come from ./contract. */

export class StreamApiError extends Error {
  constructor(message: string, readonly code: StreamErrorCode | 'UNKNOWN', readonly usage?: StreamUsage) {
    super(message);
    this.name = 'StreamApiError';
  }
}

interface MatchStreamRow {
  id: string;
  /** Cricket match; null for racquet-sport streams. */
  match_id: string | null;
  /** Racquet-sport match (public.sport_scoring_matches); null for cricket. */
  sport_scoring_match_id?: string | null;
  sport: MatchStream['sport'];
  status: MatchStream['status'];
  visibility: MatchStream['visibility'];
  playback_url: string | null;
  replay_url: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  end_reason?: StreamEndReason | null;
  provider?: 'CLOUDFLARE' | 'YOUTUBE' | null;
  youtube_video_id?: string | null;
  youtube_channel_kind?: 'ORGANISER' | 'SPORTSTAGE' | null;
  youtube_channel_title?: string | null;
  youtube_embeddable?: boolean | null;
  youtube_latency?: 'normal' | 'low' | 'ultraLow' | null;
  burned_in_score?: boolean | null;
}

export const MATCH_STREAM_COLUMNS = 'id, match_id, sport_scoring_match_id, sport, status, visibility, playback_url, replay_url, started_at, ended_at, created_at, end_reason, provider, youtube_video_id, youtube_channel_kind, youtube_channel_title, youtube_embeddable, youtube_latency, burned_in_score';

export function mapMatchStream(row: MatchStreamRow): MatchStream {
  return {
    id: row.id,
    matchId: row.match_id ?? row.sport_scoring_match_id ?? '',
    sport: row.sport,
    status: row.status,
    visibility: row.visibility,
    playbackUrl: row.playback_url ?? undefined,
    replayUrl: row.replay_url ?? undefined,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    createdAt: row.created_at,
    endReason: row.end_reason ?? undefined,
    provider: row.provider ?? 'CLOUDFLARE',
    youtube: row.provider === 'YOUTUBE' && row.youtube_video_id ? {
      videoId: row.youtube_video_id,
      channelKind: row.youtube_channel_kind ?? 'SPORTSTAGE',
      channelTitle: row.youtube_channel_title ?? undefined,
      embeddable: row.youtube_embeddable ?? true,
      watchUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(row.youtube_video_id)}`,
      latency: row.youtube_latency ?? 'low',
    } : undefined,
    burnedInScore: row.burned_in_score ?? false,
  };
}

async function invoke<T>(name: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await getSupabaseClient().functions.invoke(name, { body });
  if (error) {
    // FunctionsHttpError keeps the response; read our { error, code } body when present.
    const context = (error as { context?: Response }).context;
    const payload = context && typeof context.json === 'function'
      ? await context.json().catch(() => undefined) as { error?: string; code?: StreamErrorCode; usage?: StreamUsage } | undefined
      : undefined;
    throw new StreamApiError(payload?.error ?? 'Live video is unavailable. Please try again.', payload?.code ?? 'UNKNOWN', payload?.usage);
  }
  return data as T;
}

let channelCounter = 0;

/** The match_streams column that holds a match id of this sport. */
export function matchColumnFor(sport: StreamSport): 'match_id' | 'sport_scoring_match_id' {
  return sport === 'CRICKET' ? 'match_id' : 'sport_scoring_match_id';
}

export const streamApi = {
  /** The newest stream for a match that the user is allowed to see, if any. */
  async getForMatch(matchId: string, sport: StreamSport = 'CRICKET'): Promise<MatchStream | undefined> {
    const { data, error } = await getSupabaseClient().from('match_streams')
      .select(MATCH_STREAM_COLUMNS)
      .eq(matchColumnFor(sport), matchId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new StreamApiError(error.message, 'UNKNOWN');
    return data ? mapMatchStream(data as MatchStreamRow) : undefined;
  },

  /** One stream by id, if the user may see it. The publisher follows its own stream with this. */
  async get(streamId: string): Promise<MatchStream | undefined> {
    const { data, error } = await getSupabaseClient().from('match_streams')
      .select(MATCH_STREAM_COLUMNS)
      .eq('id', streamId)
      .maybeSingle();
    if (error) throw new StreamApiError(error.message, 'UNKNOWN');
    return data ? mapMatchStream(data as MatchStreamRow) : undefined;
  },

  /** Calls onChange whenever a stream row for this match changes. Returns unsubscribe. */
  subscribeToMatch(matchId: string, onChange: () => void, sport: StreamSport = 'CRICKET'): () => void {
    const client = getSupabaseClient();
    channelCounter += 1;
    const channel = client.channel(`match-streams:${matchId}:${channelCounter}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'match_streams', filter: `${matchColumnFor(sport)}=eq.${matchId}` }, onChange)
      .subscribe();
    return () => { void client.removeChannel(channel); };
  },

  /** Creates (or returns the active) stream, with the paying account's minutes allowance. */
  async create(request: CreateStreamRequest): Promise<CreateStreamResponse> {
    return invoke<CreateStreamResponse>(STREAM_FUNCTIONS.create, { ...request });
  },

  /** Signed, short-lived URL for a non-public stream (see requiresSignedPlayback). */
  async playback(streamId: string, kind: StreamPlaybackRequest['kind']): Promise<StreamPlaybackResponse> {
    return invoke<StreamPlaybackResponse>(STREAM_FUNCTIONS.playback, { streamId, kind });
  },

  /** Reports a stream to moderators. One report per user per stream; repeats are ignored. */
  async report(input: StreamReportInput): Promise<void> {
    const { error } = await getSupabaseClient().from('stream_reports')
      .upsert({ stream_id: input.streamId, reason: input.reason, details: input.details?.slice(0, 500) ?? null },
        { onConflict: 'stream_id,reporter_id', ignoreDuplicates: true });
    if (error) throw new StreamApiError('Your report could not be sent. Please try again.', 'UNKNOWN');
  },

  /** One-time ingest credentials. Keep in memory only; never log or store. */
  async credentials(streamId: string, retryDelayMs = 1500): Promise<StreamCredentialsResponse> {
    // Right after creation the provider input can briefly be "still being
    // prepared" (PROVIDER_UNAVAILABLE); retry twice before giving up.
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await invoke<StreamCredentialsResponse>(STREAM_FUNCTIONS.credentials, { streamId });
      } catch (cause) {
        if (attempt >= 2 || !(cause instanceof StreamApiError) || cause.code !== 'PROVIDER_UNAVAILABLE') throw cause;
        await new Promise(resolve => setTimeout(resolve, retryDelayMs * (attempt + 1)));
      }
    }
  },

  async end(streamId: string): Promise<MatchStream> {
    return (await invoke<EndStreamResponse>(STREAM_FUNCTIONS.end, { streamId })).stream;
  },
};
