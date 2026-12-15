import { ACTIVE_STREAM_STATUSES, STREAM_LIMITS, requiresSignedPlayback } from './constants.mjs';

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
  RATE_LIMITED: 429,
  SPORT_NOT_AVAILABLE: 400,
});

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  });
}

/** Every non-2xx response: { error, code } (contract StreamFunctionError), plus optional extras such as usage. */
export function fail(code, error, status = STATUS_BY_CODE[code], extra = {}) {
  return json(status, { ...extra, error, code });
}

/** MINUTES_BUDGET_EXCEEDED with the usage, so the app can say when minutes reset. */
export function budgetExceeded(usage, error = 'This account has used its live video minutes for this month.') {
  return fail('MINUTES_BUDGET_EXCEEDED', error, undefined, { usage });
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

/** The match in its own sport: match_id for cricket, sport_scoring_match_id for racquet sports. */
export function streamMatchId(row) {
  return row.match_id ?? row.sport_scoring_match_id;
}

/** The row's sport; rows from before racquet sports have no other value than CRICKET. */
export function streamSport(row) {
  return row.sport ?? 'CRICKET';
}

/**
 * Ids and signing requirement sent with every live input create/update (a PUT
 * must not drop requireSignedURLs). Cricket ids are unchanged; other sports
 * add their sport so the provider meta names the right match.
 */
export function inputIds(row) {
  const ids = { streamId: row.id, matchId: streamMatchId(row), requireSignedURLs: requiresSignedPlayback(row.visibility) };
  const sport = streamSport(row);
  return sport === 'CRICKET' ? ids : { ...ids, sport };
}

/** get_stream_usage row -> contract StreamUsage. */
export function toUsage(row) {
  return {
    allowanceMinutes: row.allowance_minutes,
    usedMinutes: row.used_minutes,
    remainingMinutes: row.remaining_minutes,
    periodEndsAt: new Date(row.period_ends_at).toISOString(),
  };
}

/** Past the allowance plus the grace: credentials are refused and the sweep ends live streams. */
export function isPastGrace(usage) {
  return usage.usedMinutes > usage.allowanceMinutes + STREAM_LIMITS.budgetGraceMinutes;
}

/** Row -> contract MatchStream. Only client-safe fields. */
export function toMatchStream(row) {
  return {
    id: row.id,
    matchId: streamMatchId(row),
    sport: row.sport,
    status: row.status,
    visibility: row.visibility,
    playbackUrl: row.playback_url ?? undefined,
    replayUrl: row.replay_url ?? undefined,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    createdAt: row.created_at,
    endReason: row.end_reason ?? undefined,
  };
}
