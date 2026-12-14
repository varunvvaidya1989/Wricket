import { getSupabaseClient } from '@/lib/supabase/client';

import {
  STREAM_FUNCTIONS,
  type CreateStreamRequest,
  type CreateStreamResponse,
  type EndStreamResponse,
  type MatchStream,
  type StreamCredentialsResponse,
  type StreamErrorCode,
} from './contract';

/** Client for the live video backend. Shapes come from ./contract. */

export class StreamApiError extends Error {
  constructor(message: string, readonly code: StreamErrorCode | 'UNKNOWN') {
    super(message);
    this.name = 'StreamApiError';
  }
}

interface MatchStreamRow {
  id: string;
  match_id: string;
  sport: MatchStream['sport'];
  status: MatchStream['status'];
  visibility: MatchStream['visibility'];
  playback_url: string | null;
  replay_url: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
}

export const MATCH_STREAM_COLUMNS = 'id, match_id, sport, status, visibility, playback_url, replay_url, started_at, ended_at, created_at';

export function mapMatchStream(row: MatchStreamRow): MatchStream {
  return {
    id: row.id,
    matchId: row.match_id,
    sport: row.sport,
    status: row.status,
    visibility: row.visibility,
    playbackUrl: row.playback_url ?? undefined,
    replayUrl: row.replay_url ?? undefined,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    createdAt: row.created_at,
  };
}

async function invoke<T>(name: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await getSupabaseClient().functions.invoke(name, { body });
  if (error) {
    // FunctionsHttpError keeps the response; read our { error, code } body when present.
    const context = (error as { context?: Response }).context;
    const payload = context && typeof context.json === 'function'
      ? await context.json().catch(() => undefined) as { error?: string; code?: StreamErrorCode } | undefined
      : undefined;
    throw new StreamApiError(payload?.error ?? 'Live video is unavailable. Please try again.', payload?.code ?? 'UNKNOWN');
  }
  return data as T;
}

let channelCounter = 0;

export const streamApi = {
  /** The newest stream for a match that the user is allowed to see, if any. */
  async getForMatch(matchId: string): Promise<MatchStream | undefined> {
    const { data, error } = await getSupabaseClient().from('match_streams')
      .select(MATCH_STREAM_COLUMNS)
      .eq('match_id', matchId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new StreamApiError(error.message, 'UNKNOWN');
    return data ? mapMatchStream(data as MatchStreamRow) : undefined;
  },

  /** Calls onChange whenever a stream row for this match changes. Returns unsubscribe. */
  subscribeToMatch(matchId: string, onChange: () => void): () => void {
    const client = getSupabaseClient();
    channelCounter += 1;
    const channel = client.channel(`match-streams:${matchId}:${channelCounter}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'match_streams', filter: `match_id=eq.${matchId}` }, onChange)
      .subscribe();
    return () => { void client.removeChannel(channel); };
  },

  async create(request: CreateStreamRequest): Promise<MatchStream> {
    return (await invoke<CreateStreamResponse>(STREAM_FUNCTIONS.create, { ...request })).stream;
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
