// Test doubles for the stream-* handler tests (Vitest only; never deployed).
import { vi } from 'vitest';

import { FallbackFullError } from './store.mjs';

import type { CloudflareStream, SportMatch, StreamTitleParts, YouTubeChannelRef, YouTubeConnectionRow, YouTubeLive, YouTubeLiveOptions, StreamRow, StreamSport, StreamStore, SweepCutoffs, UsageRow, UserAuth, UserFunctionDeps } from './types.d.mts';

export const USER = '00000000-0000-4000-8000-0000000000a1';
export const OTHER_USER = '00000000-0000-4000-8000-0000000000a2';
export const MATCH = '00000000-0000-4000-8000-0000000000b1';
/** A badminton competition match and a badminton friendly (public.sport_scoring_matches). */
export const SPORT_MATCH = '00000000-0000-4000-8000-0000000000b2';
export const FRIENDLY_SPORT_MATCH = '00000000-0000-4000-8000-0000000000b3';
export const SPORT_BILLING_OWNER = '00000000-0000-4000-8000-0000000000f2';
export const STREAM = '00000000-0000-4000-8000-0000000000c1';
export const INPUT = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
export const STREAM_KEY = 'secret-stream-key-abc123';
export const NOW = new Date('2026-12-14T10:00:00.000Z');
export const BILLING_OWNER = '00000000-0000-4000-8000-0000000000f1';

export function usageRow(used = 100, allowance = 600): UsageRow {
  return { allowance_minutes: allowance, used_minutes: used, remaining_minutes: Math.max(allowance - used, 0), period_ends_at: '2027-01-01T00:00:00+00:00' };
}

const ACTIVE = ['CREATED', 'LIVE', 'RECONNECTING'];

export function streamRow(overrides: Partial<StreamRow> = {}): StreamRow {
  return {
    id: STREAM, match_id: MATCH, sport: 'CRICKET', status: 'CREATED', visibility: 'TOURNAMENT',
    playback_url: `https://customer-code1.cloudflarestream.com/${INPUT}/manifest/video.m3u8`, replay_url: null,
    recording_id: null, provider_input_id: INPUT, created_by: USER, billing_owner_id: BILLING_OWNER, started_at: null, ended_at: null,
    created_at: '2026-12-14T09:00:00.000Z', status_changed_at: '2026-12-14T09:00:00.000Z', ...overrides,
  };
}

/** A racquet-sport stream row (sport_scoring_match_id set, match_id null). */
export function sportStreamRow(overrides: Partial<StreamRow> = {}): StreamRow {
  return streamRow({ match_id: null, sport_scoring_match_id: SPORT_MATCH, sport: 'BADMINTON', billing_owner_id: SPORT_BILLING_OWNER, ...overrides });
}

export function defaultSportMatches(): Record<string, Omit<SportMatch, 'id'>> {
  return {
    [SPORT_MATCH]: { status: 'LIVE', sport: 'BADMINTON', friendly: false },
    [FRIENDLY_SPORT_MATCH]: { status: 'SCHEDULED', sport: 'BADMINTON', friendly: true },
  };
}

/** The match a row links to, in the column of its sport (mirrors match_streams). */
const linkOf = (row: Partial<StreamRow>) => row.match_id ?? row.sport_scoring_match_id ?? '';
const sameLink = (row: Partial<StreamRow>, matchId: string, sport: StreamSport) =>
  (sport === 'CRICKET' ? row.match_id === matchId : row.sport_scoring_match_id === matchId);

export function fakeStore(
  rows: StreamRow[] = [],
  matches: Record<string, string> = { [MATCH]: 'IN_PROGRESS' },
  sportMatches: Record<string, Omit<SportMatch, 'id'>> = defaultSportMatches(),
) {
  let counter = 0;
  const isModerationBlocked = (matchId: string, sport: StreamSport = 'CRICKET') =>
    rows.some(row => sameLink(row, matchId, sport) && row.end_reason === 'ADMIN' && !row.moderation_cleared_at);
  const store = {
    rows,
    getMatch: vi.fn(async (id: string) => (matches[id] ? { id, status: matches[id] } : null)),
    getSportMatch: vi.fn(async (id: string): Promise<SportMatch | null> => (sportMatches[id] ? { id, ...sportMatches[id] } : null)),
    getStream: vi.fn(async (id: string) => rows.find(row => row.id === id) ?? null),
    findActiveStream: vi.fn(async (matchId: string, sport: StreamSport = 'CRICKET') =>
      rows.find(row => sameLink(row, matchId, sport) && ACTIVE.includes(row.status)) ?? null),
    isModerationBlocked: vi.fn(async (matchId: string, sport: StreamSport = 'CRICKET') => isModerationBlocked(matchId, sport)),
    findStreamByInputId: vi.fn(async (inputId: string) => rows.find(row => row.provider_input_id === inputId) ?? null),
    getBillingOwner: vi.fn(async (matchId: string, sport: StreamSport = 'CRICKET'): Promise<string | null> => {
      if (sport === 'CRICKET') return matches[matchId] ? BILLING_OWNER : null;
      return sportMatches[matchId] ? SPORT_BILLING_OWNER : null;
    }),
    getUsage: vi.fn(async (_owner: string) => usageRow()),
    countCreatedSince: vi.fn(async (userId: string, sinceIso: string) =>
      rows.filter(row => row.created_by === userId && row.created_at >= sinceIso).length),
    listOverBudgetStreamIds: vi.fn(async (_limit: number): Promise<string[]> => []),
    insertStream: vi.fn(async (row: Partial<StreamRow>) => {
      const sport = row.sport ?? 'CRICKET';
      if (rows.some(existing => sameLink(existing, linkOf(row), sport) && ACTIVE.includes(existing.status))
        || isModerationBlocked(linkOf(row), sport)) return null;
      // Mirrors the match_streams_youtube_fallback_cap trigger.
      if (exceedsFallbackCap(rows, { ...row, id: '' })) throw new FallbackFullError();
      counter += 1;
      // Mirrors the match_streams_prepare trigger: the billing owner comes from the match.
      const billing = sport === 'CRICKET' ? BILLING_OWNER : SPORT_BILLING_OWNER;
      const created = streamRow({ match_id: null, ...row, id: `00000000-0000-4000-8000-00000000d00${counter}`, provider_input_id: null, playback_url: null, billing_owner_id: billing });
      rows.push(created);
      return created;
    }),
    countActiveYouTubeFallbackStreams: vi.fn(async () =>
      rows.filter(row => row.provider === 'YOUTUBE' && row.youtube_channel_kind === 'SPORTSTAGE' && ACTIVE.includes(row.status)).length),
    listActiveYouTubeStreams: vi.fn(async (limit: number) =>
      rows.filter(row => row.provider === 'YOUTUBE' && ACTIVE.includes(row.status) && row.youtube_video_id).slice(0, limit)),
    listActiveStreamsForConnection: vi.fn(async (connectionId: string) =>
      rows.filter(row => row.provider === 'YOUTUBE' && row.youtube_connection_id === connectionId && ACTIVE.includes(row.status))),
    getStreamTitleParts: vi.fn(async (_matchId: string, sport: StreamSport = 'CRICKET'): Promise<StreamTitleParts | null> => (sport === 'CRICKET'
      ? { sides: ['Alpha XI', 'Beta CC'], competition: 'Winter Cup', sportName: 'Cricket' }
      : { sides: null, competition: 'City Open', sportName: 'Badminton' })),
    listSweepCandidates: vi.fn(async (cutoffs: SweepCutoffs, limit: number) => rows.filter(row =>
      (row.status === 'RECONNECTING' && (row.status_changed_at ?? '') < cutoffs.reconnectingBefore)
      || (row.status === 'CREATED' && row.created_at < cutoffs.createdBefore)
      || (ACTIVE.includes(row.status) && row.started_at !== null && row.started_at < cutoffs.startedBefore)).slice(0, limit)),
    updateStream: vi.fn(async (id: string, patch: Partial<StreamRow>, guard: { statuses?: readonly string[]; inputMissing?: boolean; videoMissing?: boolean } = {}) => {
      const row = rows.find(candidate => candidate.id === id);
      if (!row) return null;
      if (guard.statuses && !guard.statuses.includes(row.status)) return null;
      if (guard.inputMissing && row.provider_input_id !== null) return null;
      if (guard.videoMissing && row.youtube_video_id) return null;
      const { updated_at: _ignored, ...fields } = patch as Partial<StreamRow> & { updated_at?: string };
      if ((fields.youtube_channel_kind === 'SPORTSTAGE' && row.youtube_channel_kind !== 'SPORTSTAGE')
        && exceedsFallbackCap(rows, { ...row, ...fields })) throw new FallbackFullError();
      // Mirrors the match_streams_touch trigger.
      if (fields.status && fields.status !== row.status) fields.status_changed_at = NOW.toISOString();
      // Mirrors the match_streams_prepare trigger default.
      if (fields.status === 'FAILED') fields.end_reason ??= 'PROVIDER';
      if (fields.status === 'ENDED') fields.end_reason ??= 'USER';
      Object.assign(row, fields);
      return { ...row };
    }),
  } satisfies StreamStore & { rows: StreamRow[] };
  return store;
}

/** Mirrors app_private.enforce_youtube_fallback_cap: 8 active SportStage streams at most. */
function exceedsFallbackCap(rows: StreamRow[], row: Partial<StreamRow>) {
  if (row.provider !== 'YOUTUBE' || row.youtube_channel_kind !== 'SPORTSTAGE') return false;
  return rows.filter(other => other.id !== row.id && other.provider === 'YOUTUBE' && other.youtube_channel_kind === 'SPORTSTAGE'
    && ACTIVE.includes(other.status)).length >= 8;
}

export function fakeAuth({ userId = USER as string | null, allowed = true, canView = true, admin = false } = {}) {
  return {
    getUserId: vi.fn(async (token: string) => (token === 'user-jwt' ? userId : null)),
    canStream: vi.fn(async () => allowed),
    canViewStream: vi.fn(async () => canView),
    isPlatformAdmin: vi.fn(async () => admin),
  } satisfies UserAuth;
}

export function fakeCloudflare() {
  return {
    playbackUrl: vi.fn((uid: string) => `https://customer-code1.cloudflarestream.com/${uid}/manifest/video.m3u8`),
    createLiveInput: vi.fn(async () => ({ uid: INPUT })),
    getIngest: vi.fn(async () => ({ rtmpsUrl: 'rtmps://live.cloudflare.com:443/live/', streamKey: STREAM_KEY })),
    disableLiveInput: vi.fn(async () => undefined),
    deleteLiveInput: vi.fn(async () => undefined),
  } satisfies CloudflareStream;
}

export const VIDEO = 'yt-video-0001';
export const YT_STREAM = 'yt-stream-0001';
export const YT_KEY = 'secret-youtube-key-xyz789';
export const CONNECTION = '00000000-0000-4000-8000-0000000000e1';

export function connectionRow(overrides: Partial<YouTubeConnectionRow> = {}): YouTubeConnectionRow {
  return {
    id: CONNECTION, account_id: BILLING_OWNER, channel_id: 'UCclubtv0001', channel_title: 'Club TV',
    refresh_token_ciphertext: 'Y2lwaGVydGV4dA==', refresh_token_iv: 'aXYxMjM0NTY3OA==', scopes: [],
    live_ready: true, embed_ready: true, live_blocked: false, status: 'CONNECTED', connected_at: '2026-12-01T00:00:00.000Z', ...overrides,
  };
}

/** A YouTube stream row on the SportStage channel (override for the organiser's). */
export function youtubeRow(overrides: Partial<StreamRow> = {}): StreamRow {
  return streamRow({
    visibility: 'PUBLIC', provider: 'YOUTUBE', provider_input_id: null, playback_url: null,
    youtube_video_id: VIDEO, youtube_stream_id: YT_STREAM, youtube_channel_kind: 'SPORTSTAGE', youtube_channel_title: 'SportStage',
    youtube_embeddable: true, youtube_latency: 'low', youtube_made_for_kids: false, youtube_connection_id: null, ...overrides,
  });
}

/** Fake YouTubeLive: one connection per account in `connections`, unique ids per broadcast. */
export function fakeYouTube({ connections = {} as Record<string, YouTubeConnectionRow>, fallbackEnabled = true, enabled = true } = {}) {
  let counter = 0;
  const youtube = {
    enabled,
    fallback: { enabled: fallbackEnabled, maxConcurrent: 8, channelTitle: 'SportStage' },
    connections,
    getConnection: vi.fn(async (accountId: string) => connections[accountId] ?? null),
    blocked: new Set<string>(),
    isBlocked: vi.fn(async (accountId: string): Promise<boolean> => youtube.blocked.has(accountId)),
    markConnection: vi.fn(async (connectionId: string, patch: Partial<YouTubeConnectionRow>) => {
      const found = Object.values(connections).find(row => row.id === connectionId);
      if (found) Object.assign(found, patch);
    }),
    createLive: vi.fn(async (_channel: YouTubeChannelRef, _options: YouTubeLiveOptions) => {
      counter += 1;
      return { videoId: `yt-video-${String(counter).padStart(4, '0')}`, streamId: `yt-stream-${String(counter).padStart(4, '0')}` };
    }),
    deleteLive: vi.fn(async () => undefined),
    getIngest: vi.fn(async () => ({ rtmpsUrl: 'rtmps://a.rtmps.youtube.com/live2', streamKey: YT_KEY })),
    endBroadcast: vi.fn(async (): Promise<'completed' | 'already-complete' | 'deleted' | 'missing'> => 'completed'),
    listBroadcasts: vi.fn(async (_channel: YouTubeChannelRef, _ids: string[]): Promise<Awaited<ReturnType<YouTubeLive['listBroadcasts']>>> => ({})),
  } satisfies YouTubeLive & { connections: Record<string, YouTubeConnectionRow>; blocked: Set<string> };
  return youtube;
}

export function deps<O extends Partial<UserFunctionDeps> = Record<never, never>>(overrides: O = {} as O) {
  const base = { store: fakeStore(), auth: fakeAuth(), cloudflare: fakeCloudflare(), log: vi.fn(), now: () => NOW };
  return { ...base, ...overrides } as Omit<typeof base, keyof O> & O;
}

export function post(body: unknown, { token = 'user-jwt' as string | null, method = 'POST' } = {}) {
  return new Request('https://example.test/functions/v1/stream', {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

export async function read(response: Response) {
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
