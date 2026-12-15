import { ProviderError } from './cloudflare.mjs';
import { MAX_REQUEST_BYTES } from './constants.mjs';
import { CORS_HEADERS, UUID_PATTERN, bearerToken, fail, parseJsonObject, readBody, streamMatchId, streamSport } from './http.mjs';

/**
 * Shared wrapper for the signed-in stream functions (create, credentials, end):
 * CORS, POST only, bearer token, configuration, body parsing, user lookup and
 * redacted error handling. `run` receives { body, token, userId, now }.
 *
 * deps: { store, auth, cloudflare, now?, log? }. Any of store/auth/cloudflare
 * null means a missing secret -> PROVIDER_UNAVAILABLE, never a crash.
 */
export function createUserFunction(name, deps, run) {
  const now = deps.now ?? (() => new Date());
  return async request => {
    if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
    if (request.method !== 'POST') return fail('INVALID_REQUEST', 'POST required.', 405);
    const token = bearerToken(request);
    if (!token) return fail('UNAUTHENTICATED', 'Sign in to use live video.');
    if (!deps.store || !deps.auth || !deps.cloudflare) {
      return fail('PROVIDER_UNAVAILABLE', 'Live video is not available right now.');
    }
    const raw = await readBody(request, MAX_REQUEST_BYTES);
    if (raw === null) return fail('INVALID_REQUEST', 'Request too large.', 413);
    const body = parseJsonObject(raw);
    if (!body) return fail('INVALID_REQUEST', 'A JSON object body is required.');
    try {
      const userId = await deps.auth.getUserId(token);
      if (!userId) return fail('UNAUTHENTICATED', 'Your session has expired. Sign in again.');
      return await run({ body, token, userId, now: now() });
    } catch (error) {
      // Error objects may wrap provider responses; log only the category.
      const provider = error instanceof ProviderError;
      deps.log?.(`${name}.failed`, { kind: provider ? 'provider' : 'backend', status: provider ? error.status : undefined });
      return provider
        ? fail('PROVIDER_UNAVAILABLE', 'The video service did not respond. Please try again.', 502)
        : fail('PROVIDER_UNAVAILABLE', 'Live video is temporarily unavailable. Please try again.');
    }
  };
}

/**
 * Validates body.streamId, loads the row and checks the caller may stream its
 * match (cricket or racquet sport, by the row's link column).
 */
export async function loadAuthorisedStream(deps, body, token) {
  const { streamId } = body;
  if (typeof streamId !== 'string' || !UUID_PATTERN.test(streamId)) {
    return { response: fail('INVALID_REQUEST', 'A valid streamId is required.') };
  }
  const stream = await deps.store.getStream(streamId);
  if (!stream) return { response: fail('NOT_FOUND', 'Stream not found.') };
  if (!(await deps.auth.canStream(token, streamMatchId(stream), streamSport(stream)))) {
    return { response: fail('FORBIDDEN', 'Only the match scorer or a tournament organiser can manage this stream.') };
  }
  return { stream };
}
