// Test doubles for the stream-* handler tests (Vitest only; never deployed).
import { vi } from 'vitest';

import type { CloudflareStream, StreamRow, StreamStore, SweepCutoffs, UsageRow, UserAuth, UserFunctionDeps } from './types.d.mts';

export const USER = '00000000-0000-4000-8000-0000000000a1';
export const OTHER_USER = '00000000-0000-4000-8000-0000000000a2';
export const MATCH = '00000000-0000-4000-8000-0000000000b1';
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

export function fakeStore(rows: StreamRow[] = [], matches: Record<string, string> = { [MATCH]: 'IN_PROGRESS' }) {
  let counter = 0;
  const isModerationBlocked = (matchId: string) =>
    rows.some(row => row.match_id === matchId && row.end_reason === 'ADMIN' && !row.moderation_cleared_at);
  const store = {
    rows,
    getMatch: vi.fn(async (id: string) => (matches[id] ? { id, status: matches[id] } : null)),
    getStream: vi.fn(async (id: string) => rows.find(row => row.id === id) ?? null),
    findActiveStream: vi.fn(async (matchId: string) => rows.find(row => row.match_id === matchId && ACTIVE.includes(row.status)) ?? null),
    isModerationBlocked: vi.fn(async (matchId: string) => isModerationBlocked(matchId)),
    findStreamByInputId: vi.fn(async (inputId: string) => rows.find(row => row.provider_input_id === inputId) ?? null),
    getBillingOwner: vi.fn(async (matchId: string): Promise<string | null> => (matches[matchId] ? BILLING_OWNER : null)),
    getUsage: vi.fn(async (_owner: string) => usageRow()),
    countCreatedSince: vi.fn(async (userId: string, sinceIso: string) =>
      rows.filter(row => row.created_by === userId && row.created_at >= sinceIso).length),
    listOverBudgetStreamIds: vi.fn(async (_limit: number): Promise<string[]> => []),
    insertStream: vi.fn(async (row: Partial<StreamRow>) => {
      if (rows.some(existing => existing.match_id === row.match_id && ACTIVE.includes(existing.status))
        || isModerationBlocked(row.match_id ?? '')) return null;
      counter += 1;
      const created = streamRow({ ...row, id: `00000000-0000-4000-8000-00000000d00${counter}`, provider_input_id: null, playback_url: null });
      rows.push(created);
      return created;
    }),
    listSweepCandidates: vi.fn(async (cutoffs: SweepCutoffs, limit: number) => rows.filter(row =>
      (row.status === 'RECONNECTING' && (row.status_changed_at ?? '') < cutoffs.reconnectingBefore)
      || (row.status === 'CREATED' && row.created_at < cutoffs.createdBefore)
      || (ACTIVE.includes(row.status) && row.started_at !== null && row.started_at < cutoffs.startedBefore)).slice(0, limit)),
    updateStream: vi.fn(async (id: string, patch: Partial<StreamRow>, guard: { statuses?: readonly string[]; inputMissing?: boolean } = {}) => {
      const row = rows.find(candidate => candidate.id === id);
      if (!row) return null;
      if (guard.statuses && !guard.statuses.includes(row.status)) return null;
      if (guard.inputMissing && row.provider_input_id !== null) return null;
      const { updated_at: _ignored, ...fields } = patch as Partial<StreamRow> & { updated_at?: string };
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
