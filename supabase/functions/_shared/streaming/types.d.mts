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
  listSweepCandidates(cutoffs: SweepCutoffs, limit: number): Promise<StreamRow[]>;
  updateStream(id: string, patch: Partial<StreamRow> & { updated_at?: string },
    guard?: { statuses?: readonly string[]; inputMissing?: boolean }): Promise<StreamRow | null>;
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
  sweepSecret: string | null;
  now?: () => Date;
  log?: StreamLog;
}

export type EdgeHandler = (request: Request) => Promise<Response>;
