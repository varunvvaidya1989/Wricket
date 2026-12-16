import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ANON, SERVICE, createStage1Db, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';

/**
 * Tester-owned grants matrix for 20261217090000_youtube_streaming.sql
 * (docs/streaming/youtube-streaming-requirements.md Y1), every migration
 * applied on PGlite. Complements lib/streaming/youtube-migration.test.ts by
 * enumerating privileges from the catalog instead of probing named columns,
 * so a future column or grant cannot widen client access unnoticed.
 */

/** streamApi MATCH_STREAM_COLUMNS: exactly what clients may read. */
const CLIENT_COLUMNS = ['id', 'match_id', 'sport_scoring_match_id', 'sport', 'status', 'visibility', 'playback_url', 'replay_url',
  'started_at', 'ended_at', 'created_at', 'end_reason', 'provider', 'youtube_video_id', 'youtube_channel_kind', 'youtube_channel_title',
  'youtube_embeddable', 'youtube_latency', 'burned_in_score'];
const YOUTUBE_CLIENT_COLUMNS = ['provider', 'youtube_video_id', 'youtube_channel_kind', 'youtube_channel_title', 'youtube_embeddable',
  'youtube_latency', 'burned_in_score'];
const YOUTUBE_SERVER_ONLY = ['youtube_stream_id', 'youtube_connection_id', 'youtube_made_for_kids'];
/** Every app_private table the YouTube migration adds (found by name, so new ones are covered). */
const youtubeTables = async () => (await db.query<{ name: string }>(`select 'app_private.' || c.relname as name from pg_class c
  join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'app_private' and c.relkind = 'r' and c.relname like 'youtube\_%' order by 1`)).rows.map(r => r.name);
/** Every public youtube_* function (service-role RPCs), with its signature. */
const youtubeRpcs = async () => (await db.query<{ signature: string; secdef: boolean; config: string[] | null }>(`select p.oid::regprocedure::text as signature,
  p.prosecdef as secdef, p.proconfig as config from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname like 'youtube\_%' order by 1`)).rows;

const id = (n: number) => `00000000-0000-4000-8000-${(0x7700 + n).toString(16).padStart(12, '0')}`;
const owner = id(1);
const tournament = id(2);
const teamA = id(3);
const teamB = id(4);
const publicMatch = id(5);
const stranger: Persona = { name: 'stranger', account: id(9), role: 'authenticated' };

let db: PGlite;

async function readableColumns(role: string): Promise<string[]> {
  const { rows } = await db.query<{ column_name: string }>(`select a.attname as column_name from pg_attribute a
    where a.attrelid = 'public.match_streams'::regclass and a.attnum > 0 and not a.attisdropped
      and has_column_privilege($1, 'public.match_streams', a.attname, 'SELECT') order by a.attname`, [role]);
  return rows.map(row => row.column_name);
}

describe('YouTube grants matrix (catalog, all migrations)', () => {
  beforeAll(async () => {
    db = await createStage1Db();
    await db.exec(`
      insert into auth.users(id) values ('${owner}'), ('${stranger.account}');
      insert into public.profiles(id, display_name) values ('${owner}', 'Owner'), ('${stranger.account}', 'Stranger');
      insert into public.tournaments(id, name, format, start_date, created_by, visibility, guest_viewing)
        values ('${tournament}', 'Cup', 'T20', '2026-12-01', '${owner}', 'PUBLIC', true);
      insert into public.teams(id, tournament_id, name, short_name, color_hex) values
        ('${teamA}', '${tournament}', 'Alpha', 'ALP', '#112233'), ('${teamB}', '${tournament}', 'Beta', 'BET', '#445566');
      insert into public.matches(id, tournament_id, team_a_id, team_b_id, format, visibility, status, created_by) values
        ('${publicMatch}', '${tournament}', '${teamA}', '${teamB}', 'T20', 'PUBLIC', 'IN_PROGRESS', '${owner}');`);
  }, 180_000);

  afterAll(async () => { await db?.close(); });

  it.each(['anon', 'authenticated'])('%s can read exactly the streamApi columns of match_streams', async role => {
    const readable = await readableColumns(role);
    expect(readable).toEqual([...CLIENT_COLUMNS].sort());
    for (const column of YOUTUBE_CLIENT_COLUMNS) expect(readable).toContain(column);
    for (const column of YOUTUBE_SERVER_ONLY) expect(readable).not.toContain(column);
  });

  it.each(['anon', 'authenticated'])('%s has no table-wide select and cannot write match_streams', async role => {
    const { rows: [row] } = await db.query<Record<string, boolean>>(`select
      has_table_privilege($1, 'public.match_streams', 'SELECT') as sel,
      has_table_privilege($1, 'public.match_streams', 'INSERT') as ins,
      has_table_privilege($1, 'public.match_streams', 'UPDATE') as upd,
      has_table_privilege($1, 'public.match_streams', 'DELETE') as del`, [role]);
    expect(row).toEqual({ sel: false, ins: false, upd: false, del: false });
  });

  it('select * is refused for clients (a careless select would otherwise leak server-only columns)', async () => {
    for (const persona of [ANON, stranger]) {
      await expect(runAs(db, persona, 'select * from public.match_streams')).rejects.toThrow(/permission denied/);
    }
  });

  it('YouTube connection and OAuth state tables are unreachable for clients', async () => {
    for (const role of ['anon', 'authenticated']) {
      const tables = await youtubeTables();
      expect(tables).toEqual(expect.arrayContaining(['app_private.youtube_connections', 'app_private.youtube_oauth_states',
        'app_private.youtube_pending_connections', 'app_private.youtube_blocked_channels']));
      for (const table of tables) {
        const { rows: [row] } = await db.query<Record<string, boolean>>(`select
          has_table_privilege($1, $2, 'SELECT') as sel, has_table_privilege($1, $2, 'INSERT') as ins,
          has_table_privilege($1, $2, 'UPDATE') as upd, has_table_privilege($1, $2, 'DELETE') as del`, [role, table]);
        expect(row, `${role} ${table}`).toEqual({ sel: false, ins: false, upd: false, del: false });
      }
    }
    // authenticated has had schema usage since 20260726131507 (private RPCs); table privileges above are what keep it out.
    const { rows: [schema] } = await db.query<{ usage: boolean }>(`select has_schema_privilege('anon', 'app_private', 'USAGE') as usage`);
    expect(schema.usage).toBe(false);
  });

  it('service-role RPCs are executable by service_role only; get_my_youtube_connection by signed-in users only', async () => {
    const rpcs = await youtubeRpcs();
    expect(rpcs.map(r => r.signature)).toEqual(expect.arrayContaining([
      'youtube_create_oauth_state(uuid,text,text,text)', 'youtube_consume_oauth_state(text)', 'youtube_get_connection(uuid,uuid)',
      'youtube_save_connection(uuid,text,text,text,text,text[],boolean,boolean,boolean)', 'youtube_update_connection(uuid,boolean,boolean,boolean,text)',
      'youtube_delete_connection(uuid)', 'youtube_save_pending_connection(uuid,text,text,text,text,text,text[],boolean,boolean,boolean)',
      'youtube_take_pending_connection(text)', 'youtube_is_blocked(uuid)', 'youtube_claim_readiness_check(uuid)',
    ]));
    for (const { signature } of rpcs) {
      const { rows: [row] } = await db.query<Record<string, boolean>>(`select
        has_function_privilege('anon', $1, 'EXECUTE') as anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') as auth,
        has_function_privilege('service_role', $1, 'EXECUTE') as svc`, [signature]);
      expect(row, signature).toEqual({ anon: false, auth: false, svc: true });
    }
    const { rows: [mine] } = await db.query<Record<string, boolean>>(`select
      has_function_privilege('anon', 'public.get_my_youtube_connection()', 'EXECUTE') as anon,
      has_function_privilege('authenticated', 'public.get_my_youtube_connection()', 'EXECUTE') as auth`);
    expect(mine).toEqual({ anon: false, auth: true });
  });

  it('every definer function added for YouTube pins search_path', async () => {
    const rows = [...await youtubeRpcs()];
    const { rows: [mine] } = await db.query<{ signature: string; secdef: boolean; config: string[] | null }>(`select p.oid::regprocedure::text as signature,
      p.prosecdef as secdef, p.proconfig as config from pg_proc p where p.oid = 'public.get_my_youtube_connection()'::regprocedure`);
    for (const row of [...rows, mine]) {
      expect(row.secdef, row.signature).toBe(true);
      expect(row.config ?? [], row.signature).toContain('search_path=""');
    }
  });

  it('YouTube implies PUBLIC for every write path, including the service role', async () => {
    const base = `insert into public.match_streams(match_id, visibility, provider, status, created_by, youtube_channel_kind, youtube_latency, youtube_made_for_kids)`;
    for (const visibility of ['TOURNAMENT', 'FOLLOWERS']) {
      await expect(runAs(db, SERVICE, `${base} values ($1, $2, 'YOUTUBE', 'CREATED', $3, 'SPORTSTAGE', 'low', false)`, [publicMatch, visibility, owner]))
        .rejects.toThrow(/match_streams_youtube_public_only/);
    }
    const [row] = await runAs<{ id: string }>(db, SERVICE, `${base} values ($1, 'PUBLIC', 'YOUTUBE', 'CREATED', $2, 'SPORTSTAGE', 'low', false) returning id`, [publicMatch, owner]);
    await expect(runAs(db, SERVICE, `update public.match_streams set provider = 'CLOUDFLARE' where id = $1`, [row.id])).rejects.toThrow(/match_streams_youtube_fields/);
    // A guest sees the client view of the public YouTube row and nothing more.
    const seen = await runAs<Record<string, unknown>>(db, ANON, `select ${YOUTUBE_CLIENT_COLUMNS.join(', ')} from public.match_streams where id = $1`, [row.id]);
    expect(seen).toEqual([{ provider: 'YOUTUBE', youtube_video_id: null, youtube_channel_kind: 'SPORTSTAGE', youtube_channel_title: null,
      youtube_embeddable: null, youtube_latency: 'low', burned_in_score: false }]);
    await db.query('delete from public.match_streams where id = $1', [row.id]);
  });

  it('new Cloudflare rows (cricket) default to CLOUDFLARE with burned_in_score false and no YouTube fields', async () => {
    const [row] = await runAs<Record<string, unknown>>(db, SERVICE, `insert into public.match_streams(match_id, visibility, created_by)
      values ($1, 'PUBLIC', $2) returning provider, burned_in_score, youtube_channel_kind, youtube_latency, youtube_made_for_kids`, [publicMatch, owner]);
    expect(row).toEqual({ provider: 'CLOUDFLARE', burned_in_score: false, youtube_channel_kind: null, youtube_latency: null, youtube_made_for_kids: null });
    await db.query('delete from public.match_streams where match_id = $1', [publicMatch]);
  });
});
