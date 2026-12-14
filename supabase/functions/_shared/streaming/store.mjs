import { ACTIVE_STREAM_STATUSES, STREAM_ROW_COLUMNS } from './constants.mjs';

export class StoreError extends Error {
  constructor(operation) {
    super(`match_streams ${operation} failed`);
    this.name = 'StoreError';
  }
}

async function single(operation, query) {
  const { data, error } = await query;
  if (error) throw new StoreError(operation);
  return data ?? null;
}

/**
 * match_streams access with the service-role client (bypasses RLS: the only
 * writer). `client` is a supabase-js client.
 */
export function createStreamStore(client) {
  const streams = () => client.from('match_streams');
  return {
    getMatch: matchId => single('match read',
      client.from('matches').select('id, status').eq('id', matchId).maybeSingle()),

    getStream: id => single('read', streams().select(STREAM_ROW_COLUMNS).eq('id', id).maybeSingle()),

    findActiveStream: matchId => single('active read',
      streams().select(STREAM_ROW_COLUMNS).eq('match_id', matchId).in('status', ACTIVE_STREAM_STATUSES).maybeSingle()),

    findStreamByInputId: inputId => single('input read',
      streams().select(STREAM_ROW_COLUMNS).eq('provider', 'CLOUDFLARE').eq('provider_input_id', inputId).maybeSingle()),

    /** Active streams due for expiry (see stream-sweep), oldest first, de-duplicated. */
    async listSweepCandidates({ reconnectingBefore, createdBefore, startedBefore }, limit) {
      const queries = [
        streams().select(STREAM_ROW_COLUMNS).eq('status', 'RECONNECTING').lt('status_changed_at', reconnectingBefore),
        streams().select(STREAM_ROW_COLUMNS).eq('status', 'CREATED').lt('created_at', createdBefore),
        streams().select(STREAM_ROW_COLUMNS).in('status', ACTIVE_STREAM_STATUSES).lt('started_at', startedBefore),
      ].map(query => single('sweep read', query.order('created_at', { ascending: true }).limit(limit)));
      const byId = new Map();
      for (const rows of await Promise.all(queries)) for (const row of rows ?? []) byId.set(row.id, row);
      return [...byId.values()].slice(0, limit);
    },

    /** Returns null when another active stream already exists for the match. */
    async insertStream(row) {
      const { data, error } = await streams().insert(row).select(STREAM_ROW_COLUMNS).single();
      if (error?.code === '23505') return null;
      if (error) throw new StoreError('insert');
      return data;
    },

    /**
     * Conditional update. Returns the updated row, or null when the guard did
     * not match (lost race / already ended).
     */
    updateStream(id, patch, { statuses, inputMissing = false } = {}) {
      let query = streams().update(patch).eq('id', id);
      if (statuses) query = query.in('status', statuses);
      if (inputMissing) query = query.is('provider_input_id', null);
      return single('update', query.select(STREAM_ROW_COLUMNS).maybeSingle());
    },
  };
}

/**
 * Per-request user checks with the caller's own JWT, so the permission
 * function sees auth.uid() and runs under the user's privileges.
 */
export function createUserAuth({ url, publicKey, createClient }) {
  const clientFor = token => createClient(url, publicKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  return {
    async getUserId(token) {
      const { data, error } = await clientFor(token).auth.getUser(token);
      if (error && (error.status ?? 0) >= 500) throw new StoreError('auth');
      return error ? null : data?.user?.id ?? null;
    },
    async canStream(token, matchId) {
      const { data, error } = await clientFor(token).rpc('can_stream_cricket_match', { p_match_id: matchId });
      if (error) throw new StoreError('permission');
      return data === true;
    },
  };
}
