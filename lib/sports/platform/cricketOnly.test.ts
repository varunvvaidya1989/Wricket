import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  rpcs: {} as Record<string, (args: Row) => unknown>,
  calls: [] as { name: string; args: Row }[],
  failTable: undefined as string | undefined,
}));

vi.mock('@/lib/supabase/client', () => ({
  getSupabaseClient: () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: 'me' } } }, error: null }) },
    rpc: async (name: string, args: Row) => {
      state.calls.push({ name, args });
      return { data: state.rpcs[name]?.(args) ?? null, error: null };
    },
    from: (table: string) => {
      let rows = state.tables[table] ?? [];
      const result = () => ({ data: rows, error: state.failTable === table ? new Error('offline') : null });
      const query = {
        select: () => query, order: () => query, limit: () => query,
        eq: (key: string, value: unknown) => { rows = rows.filter(row => row[key] === value); return query; },
        neq: (key: string, value: unknown) => { rows = rows.filter(row => row[key] !== value); return query; },
        in: (key: string, values: unknown[]) => { rows = rows.filter(row => values.includes(row[key])); return query; },
        maybeSingle: async () => ({ ...result(), data: rows[0] ?? null }),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve),
      };
      return query;
    },
  }),
}));

const sport = (id: string, code: string) => ({ id, code, name: code, availability_status: 'AVAILABLE', app_route: null, display_order: 1 });
const link = (sportId: string, primary = false, status = 'ACTIVE') => ({ account_id: 'me', sport_id: sportId, access_status: status, is_primary: primary });

describe('cricket-only build', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('EXPO_PUBLIC_ENABLE_NON_CRICKET_SPORTS', 'false');
    state.calls = []; state.rpcs = {}; state.failTable = undefined;
    state.tables = {
      sports: [sport('c', 'CRICKET'), sport('t', 'TENNIS'), sport('b', 'BADMINTON'), sport('p', 'PADEL')],
      account_sports: [link('c'), link('t', true), link('b'), link('p', false, 'SUSPENDED')],
      profiles: [{ id: 'me', display_name: 'Player', avatar_url: null, onboarding_status: 'COMPLETED', primary_sport_id: 't' }],
      account_details: [{ account_id: 'me', completed_at: '2026-01-01' }],
    };
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('offers only cricket', async () => {
    const { stageSports, sportHome } = await import('./connectedExperience');
    expect(stageSports.map(item => item.code)).toEqual(['CRICKET']);
    expect(sportHome('TENNIS')).toBeUndefined();
  });

  it('keeps hidden sports when a member saves their account', async () => {
    const { sportstageAccountApi } = await import('@/lib/supabase/sportstageAccountApi');
    await sportstageAccountApi.saveSports('Player', ['CRICKET'], 'CRICKET');
    expect(state.calls[0].args).toMatchObject({ p_sport_codes: ['CRICKET', 'TENNIS', 'BADMINTON'], p_primary_sport_code: 'CRICKET' });

    const { accountDetailsApi } = await import('@/lib/supabase/accountDetailsApi');
    await accountDetailsApi.complete({ name: 'Player', email: 'player@example.com', phone: '+919876543210', age: '', country: '', state: '', city: '', sports: ['CRICKET'], primarySport: 'CRICKET' });
    expect(state.calls[1].args.p_sport_codes).toEqual(['CRICKET', 'TENNIS', 'BADMINTON']);
  });

  it('does not save when the hidden sports cannot be read', async () => {
    state.failTable = 'account_sports';
    const { sportstageAccountApi } = await import('@/lib/supabase/sportstageAccountApi');
    await expect(sportstageAccountApi.saveSports('Player', ['CRICKET'], 'CRICKET')).rejects.toThrow('offline');
    expect(state.calls).toEqual([]);
  });

  it('uses cricket as the primary sport when the saved primary is hidden', async () => {
    const { getCloudProfile } = await import('@/lib/supabase/profiles');
    const profile = await getCloudProfile('me');
    expect(profile?.connectedSports.map(item => item.code)).toEqual(['CRICKET']);
    expect(profile?.primarySport?.code).toBe('CRICKET');
    state.tables.account_sports = [link('t', true)];
    expect((await getCloudProfile('me'))?.primarySport).toBeUndefined();
  });

  it('looks past live pages that hold only hidden sports', async () => {
    const snapshot = (id: number, code: string) => ({ scoring_match_id: `m${id}`, sport_id: code, sport_code: code, refreshed_at: `t${id}` });
    state.rpcs.discover_sportstage_live = args => args.p_before
      ? [snapshot(20, 'CRICKET')] : Array.from({ length: Number(args.p_limit) }, (_, index) => snapshot(index, 'TENNIS'));
    state.rpcs.discover_sportstage_upcoming = () => [];
    const { sportDiscoveryApi } = await import('@/lib/supabase/sportDiscoveryApi');
    expect((await sportDiscoveryApi.discoverPage(undefined, 8)).items.map(item => item.scoringMatchId)).toEqual(['m20']);
    await sportDiscoveryApi.upcoming(5);
    expect(state.calls.at(-1)?.args.p_sport_code).toBe('CRICKET');
  });

  it('drops hidden-sport notifications and links', async () => {
    const note = (id: string, deepLink: string | null, code?: string) => ({ id, kind: 'SYSTEM', title: id, body: id, deep_link: deepLink, read_at: null, created_at: 'now', sports: code ? { code } : null });
    state.tables.sport_notifications = [note('general', null), note('cricket', '/wricket/team/1', 'CRICKET'), note('tennis', null, 'TENNIS'), note('padel', '/padel/match/1/feed')];
    const { sportOperationsApi } = await import('@/lib/supabase/sportOperationsApi');
    expect((await sportOperationsApi.notifications()).map(item => item.id)).toEqual(['general', 'cricket']);
    const { safeAuthReturnTo } = await import('@/lib/auth/returnTo');
    expect(safeAuthReturnTo('/badminton/match/1/watch')).toBeUndefined();
    expect(safeAuthReturnTo('/wricket')).toBe('/wricket');
    const { notificationDestination } = await import('./notificationDestination');
    expect(notificationDestination('/tennis/club/1')).toBeUndefined();
  });
});
