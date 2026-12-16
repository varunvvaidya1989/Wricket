import { ACTIVE_STREAM_STATUSES, STREAM_ROW_COLUMNS, matchColumnFor } from './constants.mjs';

/** The database refused a write because the SportStage YouTube channel is at its cap (SQLSTATE YTCAP). */
export class FallbackFullError extends Error {
  constructor() {
    super('SportStage YouTube channel is full');
    this.name = 'FallbackFullError';
  }
}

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

    /**
     * A racquet-sport match (public.sport_scoring_matches) with its StreamSport
     * (sports.code) and whether it is a friendly (no competition).
     */
    async getSportMatch(matchId) {
      const match = await single('sport match read', client.from('sport_scoring_matches')
        .select('id, status, sport_id, competition_id').eq('id', matchId).maybeSingle());
      if (!match) return null;
      const sport = await single('sport read', client.from('sports').select('code').eq('id', match.sport_id).maybeSingle());
      if (!sport) throw new StoreError('sport read');
      return {
        id: match.id,
        status: match.status,
        sport: String(sport.code).toUpperCase().replace(/-/g, '_'),
        friendly: !match.competition_id,
      };
    },

    getStream: id => single('read', streams().select(STREAM_ROW_COLUMNS).eq('id', id).maybeSingle()),

    findActiveStream: (matchId, sport = 'CRICKET') => single('active read',
      streams().select(STREAM_ROW_COLUMNS).eq(matchColumnFor(sport), matchId).in('status', ACTIVE_STREAM_STATUSES).maybeSingle()),

    isModerationBlocked: async (matchId, sport = 'CRICKET') => Boolean(await single('moderation read',
      streams().select('id').eq(matchColumnFor(sport), matchId).eq('end_reason', 'ADMIN').is('moderation_cleared_at', null).maybeSingle())),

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

    /**
     * Account whose minutes a new stream on this match uses: cricket tournament
     * owner or friendly creator; sport competition owner or friendly creator.
     */
    getBillingOwner: (matchId, sport = 'CRICKET') => single('billing owner', sport === 'CRICKET'
      ? client.rpc('get_stream_billing_owner', { p_match_id: matchId })
      : client.rpc('get_stream_billing_owner_for_sport', { p_ssm_id: matchId })),

    /** Minutes allowance row for the billing account (get_stream_usage). */
    async getUsage(billingOwnerId) {
      const rows = await single('usage', client.rpc('get_stream_usage', { p_billing_owner_id: billingOwnerId }));
      const row = Array.isArray(rows) ? rows[0] : rows;
      if (!row) throw new StoreError('usage');
      return row;
    },

    /** Streams this user created since the ISO time (stream-create rate limit). */
    async countCreatedSince(userId, sinceIso) {
      const { count, error } = await streams().select('id', { count: 'exact', head: true })
        .eq('created_by', userId).gte('created_at', sinceIso);
      if (error) throw new StoreError('rate count');
      return count ?? 0;
    },

    /** Ids of LIVE/RECONNECTING streams whose billing account is past allowance plus grace. */
    async listOverBudgetStreamIds(limit) {
      const rows = await single('over budget read', client.rpc('list_over_budget_streams', { p_limit: limit }));
      return (rows ?? []).map(row => (typeof row === 'string' ? row : row?.list_over_budget_streams)).filter(Boolean);
    },

    /** Active streams on the SportStage YouTube channel (stream-create's fallback cap). */
    async countActiveYouTubeFallbackStreams() {
      const { count, error } = await streams().select('id', { count: 'exact', head: true })
        .eq('provider', 'YOUTUBE').eq('youtube_channel_kind', 'SPORTSTAGE').in('status', ACTIVE_STREAM_STATUSES);
      if (error) throw new StoreError('fallback count');
      return count ?? 0;
    },

    /** Active YouTube streams with a broadcast (stream-sweep reads their YouTube status). */
    listActiveYouTubeStreams: async limit => (await single('youtube read', streams().select(STREAM_ROW_COLUMNS)
      .eq('provider', 'YOUTUBE').in('status', ACTIVE_STREAM_STATUSES).not('youtube_video_id', 'is', null)
      .order('created_at', { ascending: true }).limit(limit))) ?? [],

    /** Active YouTube streams on one organiser connection (youtube-connect disconnect ends them). */
    listActiveStreamsForConnection: async connectionId => (await single('connection streams read', streams().select(STREAM_ROW_COLUMNS)
      .eq('provider', 'YOUTUBE').eq('youtube_connection_id', connectionId).in('status', ACTIVE_STREAM_STATUSES))) ?? [],

    /**
     * Names for a YouTube title: cricket team names and tournament; for racquet
     * sports the sport and competition only (sides are players: never named).
     */
    async getStreamTitleParts(matchId, sport = 'CRICKET') {
      if (sport === 'CRICKET') {
        const match = await single('title read', client.from('matches').select('team_a_id, team_b_id, tournament_id').eq('id', matchId).maybeSingle());
        if (!match) return null;
        const teamIds = [match.team_a_id, match.team_b_id].filter(Boolean);
        const teams = teamIds.length ? await single('title read', client.from('teams').select('id, name').in('id', teamIds)) : [];
        const tournament = match.tournament_id
          ? await single('title read', client.from('tournaments').select('name').eq('id', match.tournament_id).maybeSingle()) : null;
        const nameOf = teamId => (teams ?? []).find(team => team.id === teamId)?.name ?? null;
        return { sides: [nameOf(match.team_a_id), nameOf(match.team_b_id)], competition: tournament?.name ?? null, sportName: 'Cricket' };
      }
      const match = await single('title read', client.from('sport_scoring_matches').select('sport_id, competition_id').eq('id', matchId).maybeSingle());
      if (!match) return null;
      const sportRow = await single('title read', client.from('sports').select('name').eq('id', match.sport_id).maybeSingle());
      const competition = match.competition_id
        ? await single('title read', client.from('sport_competitions').select('name').eq('id', match.competition_id).maybeSingle()) : null;
      return { sides: null, competition: competition?.name ?? null, sportName: sportRow?.name ?? null };
    },

    /** Returns null when the match already has an active stream or an uncleared takedown. */
    async insertStream(row) {
      const { data, error } = await streams().insert(row).select(STREAM_ROW_COLUMNS).single();
      if (error?.code === '23505') return null;
      if (error?.code === 'YTCAP') throw new FallbackFullError();
      if (error) throw new StoreError('insert');
      return data;
    },

    /**
     * Conditional update. Returns the updated row, or null when the guard did
     * not match (lost race / already ended).
     */
    async updateStream(id, patch, { statuses, inputMissing = false, videoMissing = false } = {}) {
      let query = streams().update(patch).eq('id', id);
      if (statuses) query = query.in('status', statuses);
      if (inputMissing) query = query.is('provider_input_id', null);
      if (videoMissing) query = query.is('youtube_video_id', null);
      const { data, error } = await query.select(STREAM_ROW_COLUMNS).maybeSingle();
      if (error?.code === 'YTCAP') throw new FallbackFullError();
      if (error) throw new StoreError('update');
      return data ?? null;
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
    /** Scorer or organiser of the match: can_stream_cricket_match, or can_stream_sport_match for racquet sports. */
    async canStream(token, matchId, sport = 'CRICKET') {
      const { data, error } = sport === 'CRICKET'
        ? await clientFor(token).rpc('can_stream_cricket_match', { p_match_id: matchId })
        : await clientFor(token).rpc('can_stream_sport_match', { p_ssm_id: matchId });
      if (error) throw new StoreError('permission');
      return data === true;
    },
    /** True when match_streams RLS lets the caller read the row (the stream audience). */
    async canViewStream(token, streamId) {
      const { data, error } = await clientFor(token).from('match_streams').select('id').eq('id', streamId).maybeSingle();
      if (error) throw new StoreError('view permission');
      return data?.id === streamId;
    },
    async isPlatformAdmin(token) {
      const { data, error } = await clientFor(token).rpc('is_stream_platform_admin');
      if (error) throw new StoreError('admin permission');
      return data === true;
    },
  };
}
