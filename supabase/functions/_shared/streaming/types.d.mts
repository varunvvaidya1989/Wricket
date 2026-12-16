export type StreamSport = 'CRICKET' | 'BADMINTON' | 'TENNIS' | 'PADEL' | 'TABLE_TENNIS' | 'PICKLEBALL';

/** Server-side match_streams row (snake_case, includes server-only columns). */
export interface StreamRow {
  id: string;
  /** Cricket match; null for racquet-sport streams. */
  match_id: string | null;
  /** Racquet-sport match (public.sport_scoring_matches); null for cricket. */
  sport_scoring_match_id?: string | null;
  sport: StreamSport;
  status: 'CREATED' | 'LIVE' | 'RECONNECTING' | 'ENDED' | 'FAILED';
  visibility: 'PUBLIC' | 'TOURNAMENT' | 'FOLLOWERS';
  playback_url: string | null;
  replay_url: string | null;
  recording_id: string | null;
  provider_input_id: string | null;
  created_by: string | null;
  billing_owner_id?: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  status_changed_at?: string;
  end_reason?: 'USER' | 'ADMIN' | 'ALLOWANCE' | 'EXPIRED' | 'PROVIDER' | null;
  end_note?: string | null;
  ended_by?: string | null;
  moderation_cleared_at?: string | null;
  last_error_code?: string | null;
  last_error_at?: string | null;
  /** Absent on rows read before the YouTube migration: CLOUDFLARE. */
  provider?: 'CLOUDFLARE' | 'YOUTUBE';
  youtube_video_id?: string | null;
  /** Server only. */
  youtube_stream_id?: string | null;
  youtube_channel_kind?: YouTubeChannelKind | null;
  youtube_channel_title?: string | null;
  youtube_embeddable?: boolean | null;
  youtube_latency?: YouTubeLatency | null;
  burned_in_score?: boolean;
  /** Server only. */
  youtube_connection_id?: string | null;
  /** Server only. */
  youtube_made_for_kids?: boolean | null;
}

export type YouTubeChannelKind = 'ORGANISER' | 'SPORTSTAGE';
export type YouTubeLatency = 'normal' | 'low' | 'ultraLow';
export interface YouTubeChannelRef { kind: YouTubeChannelKind; connectionId?: string | null }

/** public.youtube_get_connection row (server only; the ciphertext never leaves the functions). */
export interface YouTubeConnectionRow {
  id: string;
  account_id: string;
  channel_id: string;
  channel_title: string | null;
  refresh_token_ciphertext: string;
  refresh_token_iv: string;
  scopes: string[];
  live_ready: boolean;
  embed_ready: boolean;
  live_blocked: boolean;
  status: 'CONNECTED' | 'NEEDS_RECONNECT';
  checked_at?: string | null;
  connected_at?: string | null;
  updated_at?: string | null;
}

export interface YouTubeConnectionPatch {
  live_ready?: boolean;
  embed_ready?: boolean;
  live_blocked?: boolean;
  status?: 'CONNECTED' | 'NEEDS_RECONNECT';
}

export interface YouTubeLiveOptions {
  title: string;
  description: string;
  madeForKids: boolean;
  latency: YouTubeLatency;
  scheduledStartTime: string;
}

export interface YouTubeBroadcastState {
  id: string;
  lifeCycleStatus: string;
  actualStartTime: string | null;
  actualEndTime: string | null;
}

export type YouTubeEndOutcome = 'completed' | 'already-complete' | 'deleted' | 'missing';

/** YouTube Live for the stream-* functions (_shared/youtube/live.mjs). Errors are YouTubeApiError. */
export interface YouTubeLive {
  /** Server switch YOUTUBE_ENABLED. */
  enabled: boolean;
  fallback: { enabled: boolean; maxConcurrent: number; channelTitle: string };
  getConnection(accountId: string): Promise<YouTubeConnectionRow | null>;
  /** The account or its channel is recorded as blocked (survives disconnect): no fallback. */
  isBlocked(accountId: string): Promise<boolean>;
  markConnection(connectionId: string, patch: YouTubeConnectionPatch): Promise<void>;
  createLive(channel: YouTubeChannelRef, options: YouTubeLiveOptions): Promise<{ videoId: string; streamId: string }>;
  deleteLive(channel: YouTubeChannelRef, ids: { videoId: string; streamId?: string | null }): Promise<void>;
  getIngest(channel: YouTubeChannelRef, streamId: string): Promise<{ rtmpsUrl: string; streamKey: string }>;
  endBroadcast(channel: YouTubeChannelRef, videoId: string): Promise<YouTubeEndOutcome>;
  listBroadcasts(channel: YouTubeChannelRef, videoIds: string[]): Promise<Record<string, YouTubeBroadcastState>>;
}

export interface StreamTitleParts {
  /** Cricket team names; null for racquet sports (sides are players and are never named). */
  sides: (string | null)[] | null;
  competition: string | null;
  sportName: string | null;
}

/** public.get_stream_usage row. */
export interface UsageRow {
  allowance_minutes: number;
  used_minutes: number;
  remaining_minutes: number;
  period_ends_at: string;
}

/** A racquet-sport match as stream-create needs it. */
export interface SportMatch {
  id: string;
  status: string;
  sport: string;
  /** No competition: streamed to its creator and players only. */
  friendly: boolean;
}

export interface StreamStore {
  getMatch(matchId: string): Promise<{ id: string; status: string } | null>;
  getSportMatch(matchId: string): Promise<SportMatch | null>;
  getStream(id: string): Promise<StreamRow | null>;
  /** sport defaults to CRICKET (match_id); other sports look up sport_scoring_match_id. */
  findActiveStream(matchId: string, sport?: StreamSport): Promise<StreamRow | null>;
  isModerationBlocked(matchId: string, sport?: StreamSport): Promise<boolean>;
  findStreamByInputId(inputId: string): Promise<StreamRow | null>;
  getBillingOwner(matchId: string, sport?: StreamSport): Promise<string | null>;
  getUsage(billingOwnerId: string): Promise<UsageRow>;
  countCreatedSince(userId: string, sinceIso: string): Promise<number>;
  listOverBudgetStreamIds(limit: number): Promise<string[]>;
  insertStream(row: Partial<StreamRow>): Promise<StreamRow | null>;
  countActiveYouTubeFallbackStreams(): Promise<number>;
  listActiveYouTubeStreams(limit: number): Promise<StreamRow[]>;
  listActiveStreamsForConnection(connectionId: string): Promise<StreamRow[]>;
  getStreamTitleParts(matchId: string, sport?: StreamSport): Promise<StreamTitleParts | null>;
  listSweepCandidates(cutoffs: SweepCutoffs, limit: number): Promise<StreamRow[]>;
  updateStream(id: string, patch: Partial<StreamRow> & { updated_at?: string },
    guard?: { statuses?: readonly string[]; inputMissing?: boolean; videoMissing?: boolean }): Promise<StreamRow | null>;
}

export interface SweepCutoffs {
  /** ISO times: RECONNECTING since before, CREATED before, started before. */
  reconnectingBefore: string;
  createdBefore: string;
  startedBefore: string;
}

export interface UserAuth {
  getUserId(token: string): Promise<string | null>;
  canStream(token: string, matchId: string, sport?: StreamSport): Promise<boolean>;
  canViewStream(token: string, streamId: string): Promise<boolean>;
  isPlatformAdmin(token: string): Promise<boolean>;
}

export interface StreamIds { streamId: string; matchId: string; requireSignedURLs?: boolean; /** Absent for cricket. */ sport?: StreamSport }

export interface CloudflareStream {
  playbackUrl(uidOrToken: string): string;
  createLiveInput(ids: StreamIds): Promise<{ uid: string }>;
  getIngest(uid: string): Promise<{ rtmpsUrl: string; streamKey: string }>;
  disableLiveInput(uid: string, ids: StreamIds): Promise<void>;
  deleteLiveInput(uid: string): Promise<void>;
}

export interface PlaybackSigner {
  sign(sub: string, expiresAtSeconds: number, nowSeconds: number): Promise<string>;
}

export type StreamLog = (event: string, fields: Record<string, unknown>) => void;

export interface UserFunctionDeps {
  store: StreamStore | null;
  auth: UserAuth | null;
  cloudflare: CloudflareStream | null;
  /** Null or absent when the YouTube secrets are missing: YouTube requests are refused. */
  youtube?: YouTubeLive | null;
  now?: () => Date;
  log?: StreamLog;
}

export interface PlaybackDeps extends UserFunctionDeps {
  /** Null when CLOUDFLARE_STREAM_SIGNING_KEY_ID / _JWK are missing or malformed. */
  signer: PlaybackSigner | null;
}

export interface WebhookDeps {
  store: StreamStore | null;
  cloudflare: CloudflareStream | null;
  streamWebhookSecret: string | null;
  notificationWebhookSecret: string | null;
  now?: () => Date;
  log?: StreamLog;
}

export interface SweepDeps {
  store: StreamStore | null;
  cloudflare: CloudflareStream | null;
  youtube?: YouTubeLive | null;
  sweepSecret: string | null;
  now?: () => Date;
  log?: StreamLog;
}

export type EdgeHandler = (request: Request) => Promise<Response>;
