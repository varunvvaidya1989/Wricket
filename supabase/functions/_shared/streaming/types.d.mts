/** Server-side match_streams row (snake_case, includes server-only columns). */
export interface StreamRow {
  id: string;
  match_id: string;
  sport: 'CRICKET';
  status: 'CREATED' | 'LIVE' | 'RECONNECTING' | 'ENDED' | 'FAILED';
  visibility: 'PUBLIC' | 'TOURNAMENT' | 'FOLLOWERS';
  playback_url: string | null;
  replay_url: string | null;
  recording_id: string | null;
  provider_input_id: string | null;
  created_by: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  status_changed_at?: string;
}

export interface StreamStore {
  getMatch(matchId: string): Promise<{ id: string; status: string } | null>;
  getStream(id: string): Promise<StreamRow | null>;
  findActiveStream(matchId: string): Promise<StreamRow | null>;
  findStreamByInputId(inputId: string): Promise<StreamRow | null>;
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
  canStream(token: string, matchId: string): Promise<boolean>;
}

export interface StreamIds { streamId: string; matchId: string }

export interface CloudflareStream {
  playbackUrl(uid: string): string;
  createLiveInput(ids: StreamIds): Promise<{ uid: string }>;
  getIngest(uid: string): Promise<{ rtmpsUrl: string; streamKey: string }>;
  disableLiveInput(uid: string, ids: StreamIds): Promise<void>;
  deleteLiveInput(uid: string): Promise<void>;
}

export type StreamLog = (event: string, fields: Record<string, unknown>) => void;

export interface UserFunctionDeps {
  store: StreamStore | null;
  auth: UserAuth | null;
  cloudflare: CloudflareStream | null;
  now?: () => Date;
  log?: StreamLog;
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
