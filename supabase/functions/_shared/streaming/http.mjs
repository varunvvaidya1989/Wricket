import { ACTIVE_STREAM_STATUSES, STREAM_LIMITS } from './constants.mjs';

export const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
});

const STATUS_BY_CODE = Object.freeze({
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INVALID_REQUEST: 400,
  ALREADY_ENDED: 409,
  PROVIDER_UNAVAILABLE: 503,
  MINUTES_BUDGET_EXCEEDED: 429,
});

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  });
}

/** Every non-2xx response: { error, code } (contract StreamFunctionError). */
export function fail(code, error, status = STATUS_BY_CODE[code]) {
  return json(status, { error, code });
}

export function bearerToken(request) {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '');
  return match ? match[1] : null;
}

/** Raw body text, or null when it exceeds maxBytes. */
export async function readBody(request, maxBytes) {
  if (Number(request.headers.get('content-length')) > maxBytes) return null;
  const raw = await request.text();
  return new TextEncoder().encode(raw).length > maxBytes ? null : raw;
}

export function parseJsonObject(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function isActiveStatus(status) {
  return ACTIVE_STREAM_STATUSES.includes(status);
}

export function exceedsMaxDuration(row, now) {
  if (!row.started_at) return false;
  return now.getTime() - Date.parse(row.started_at) > STREAM_LIMITS.maxDurationMinutes * 60_000;
}

/** Row -> contract MatchStream. Only client-safe fields. */
export function toMatchStream(row) {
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
