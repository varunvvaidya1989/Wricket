import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

/**
 * Test-only database for the stage 1 seam tests (streaming-tester).
 *
 * Same approach as lib/streaming/streaming-scale-migration.test.ts: every
 * migration on PGlite with minimal Supabase stand-ins and a stub `realtime`
 * schema whose send() records broadcasts in realtime.messages. On top of that,
 * `restClient` is a small supabase-js lookalike (from/select/filters/rpc) that
 * runs each request as one SQL statement under the caller's role and JWT
 * subject and returns rows as JSON (to_jsonb, like PostgREST), so the app's own
 * read code (liveMatchApi.get, streamApi) and the Edge Functions' store run
 * unchanged against the real schema, RLS and triggers.
 *
 * Not exercised: a real Realtime server, PostgREST itself, the network.
 */

const MIGRATIONS_DIR = resolve(__dirname, '../../../supabase/migrations');

const SUPABASE_STUBS = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create role supabase_auth_admin; create role supabase_storage_admin;
  create schema auth; create schema storage; create schema extensions;
  create extension pg_trgm with schema extensions;
  create table auth.users(id uuid primary key default gen_random_uuid(), email text, phone text,
    raw_user_meta_data jsonb default '{}', raw_app_meta_data jsonb default '{}', email_confirmed_at timestamptz,
    phone_confirmed_at timestamptz, created_at timestamptz default now(), deleted_at timestamptz, is_anonymous boolean default false);
  create table auth.identities(id uuid primary key default gen_random_uuid(), user_id uuid, provider text, identity_data jsonb, email text);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon') $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  create table storage.buckets(id text primary key, name text, public boolean default false, file_size_limit bigint,
    allowed_mime_types text[], owner uuid, created_at timestamptz default now(), updated_at timestamptz default now());
  create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, owner_id text,
    metadata jsonb, created_at timestamptz default now(), updated_at timestamptz default now());
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  create function storage.filename(name text) returns text language sql immutable as $$ select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)] $$;
  create function storage.extension(name text) returns text language sql immutable as $$ select reverse(split_part(reverse(name), '.', 1)) $$;
  grant usage on schema auth, storage, extensions to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  create publication supabase_realtime;
  create function public.rls_auto_enable() returns void language sql as 'select';
`;

const REALTIME_STUB = `
  create schema realtime;
  create table realtime.messages(seq bigserial, id uuid primary key default gen_random_uuid(), topic text not null,
    extension text not null, payload jsonb, event text, private boolean default false, inserted_at timestamptz not null default now());
  alter table realtime.messages enable row level security;
  grant usage on schema realtime to anon, authenticated;
  grant select, insert on realtime.messages to anon, authenticated;
  grant usage on sequence realtime.messages_seq_seq to anon, authenticated;
  create function realtime.topic() returns text language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
  create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
  language plpgsql as $$
  begin
    insert into realtime.messages(topic, extension, payload, event, private) values (topic, 'broadcast', payload, event, private);
  end $$;
`;

export type DbRole = 'anon' | 'authenticated' | 'service_role';
export interface Persona { name: string; account: string | null; role: DbRole }

export const SERVICE: Persona = { name: 'service', account: null, role: 'service_role' };
export const ANON: Persona = { name: 'anon', account: null, role: 'anon' };

/** Every migration file name, in apply order. */
export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR).filter(file => file.endsWith('.sql')).sort();
}

/** Applies the given migration files, in order. */
export async function applyMigrations(db: PGlite, files: readonly string[]): Promise<void> {
  for (const file of files) await db.exec(readFileSync(resolve(MIGRATIONS_DIR, file), 'utf8'));
}

/**
 * Fresh database with every migration before `file` applied. Returns the
 * files still to apply (`file` first), so a test can seed "production" rows,
 * then apply the change under test on top of them.
 */
export async function createDbBefore(file: string): Promise<{ db: PGlite; remaining: string[] }> {
  const files = migrationFiles();
  const index = files.indexOf(file);
  if (index < 0) throw new Error(`Migration ${file} not found`);
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(SUPABASE_STUBS + REALTIME_STUB);
  await applyMigrations(db, files.slice(0, index));
  return { db, remaining: files.slice(index) };
}

/** Fresh database with every migration applied (stage 1 included, triggers installed). */
export async function createStage1Db(): Promise<PGlite> {
  const db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(SUPABASE_STUBS + REALTIME_STUB);
  await applyMigrations(db, migrationFiles());
  return db;
}

/** Runs SQL as a persona, atomically (one transaction, SET LOCAL), so concurrent requests cannot mix roles. */
export async function runAs<T extends Record<string, unknown>>(db: PGlite, persona: Persona, sql: string, params: unknown[] = [], topic?: string): Promise<T[]> {
  return db.transaction(async tx => {
    await tx.exec(`set local role ${persona.role}`);
    await tx.query(
      "select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', $2, true), set_config('realtime.topic', $3, true)",
      [persona.account ?? '', persona.role, topic ?? ''],
    );
    return (await tx.query<T>(sql, params)).rows;
  });
}

export interface BroadcastRow { seq: number; topic: string; event: string; payload: Record<string, unknown>; private: boolean }

/** Broadcasts recorded by the realtime.send stub after `afterSeq`, in send order. */
export async function broadcastsSince(db: PGlite, afterSeq = 0): Promise<BroadcastRow[]> {
  const rows = (await db.query<{ seq: string | number; topic: string; event: string; payload: Record<string, unknown>; private: boolean }>(
    'select seq, topic, event, payload, private from realtime.messages where event is not null and seq > $1 order by seq', [afterSeq])).rows;
  return rows.map(row => ({ ...row, seq: Number(row.seq) }));
}

/** Realtime's join check for a private topic: probe row inserted as admin, read back as the user. */
export async function canJoinTopic(db: PGlite, persona: Persona, topic: string): Promise<boolean> {
  const probe = (await db.query<{ id: string }>("insert into realtime.messages(topic, extension) values ($1, 'broadcast') returning id", [topic])).rows[0].id;
  try {
    return (await runAs(db, persona, 'select id from realtime.messages where id = $1', [probe], topic)).length === 1;
  } finally {
    await db.query('delete from realtime.messages where id = $1', [probe]);
  }
}

// ---------------------------------------------------------------------------
// supabase-js lookalike over PGlite (only what the code under test calls)
// ---------------------------------------------------------------------------

export interface RestError { message: string; code?: string }
export interface RestResult { data: any; error: RestError | null; count?: number | null } // eslint-disable-line @typescript-eslint/no-explicit-any

export interface RestRequestLog { kind: 'select' | 'insert' | 'update' | 'rpc' | 'count'; target: string }

const ident = (name: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Unsupported identifier in test client: ${name}`);
  return `"${name}"`;
};
const columnList = (columns: string) => columns.trim() === '*' ? '*' : columns.split(',').map(column => ident(column.trim())).join(', ');

type Filter = (param: (value: unknown) => string) => string;

class RestQuery implements PromiseLike<RestResult> {
  private op: 'select' | 'insert' | 'update' = 'select';
  private columns = '*';
  private returning: string | undefined;
  private filters: Filter[] = [];
  private orders: string[] = [];
  private limitCount: number | undefined;
  private offsetCount: number | undefined;
  private mode: 'many' | 'single' | 'maybe' = 'many';
  private head = false;
  private payload: Record<string, unknown> | undefined;
  private conflict: string | undefined;

  constructor(private readonly client: RestClient, private readonly table: string) {}

  select(columns = '*', options: { count?: 'exact'; head?: boolean } = {}) {
    if (this.op === 'select') this.columns = columns;
    else this.returning = columns;
    this.head = Boolean(options.head && options.count);
    return this;
  }
  insert(row: Record<string, unknown>) { this.op = 'insert'; this.payload = row; return this; }
  /** Only the ignoreDuplicates form (insert ... on conflict do nothing), as streamApi.report uses it. */
  upsert(row: Record<string, unknown>, options: { onConflict: string; ignoreDuplicates: true }) {
    this.op = 'insert';
    this.payload = row;
    this.conflict = columnList(options.onConflict);
    return this;
  }
  update(patch: Record<string, unknown>) { this.op = 'update'; this.payload = patch; return this; }
  eq(column: string, value: unknown) { this.filters.push(p => `${ident(column)} = ${p(value)}`); return this; }
  neq(column: string, value: unknown) { this.filters.push(p => `${ident(column)} <> ${p(value)}`); return this; }
  lt(column: string, value: unknown) { this.filters.push(p => `${ident(column)} < ${p(value)}`); return this; }
  gte(column: string, value: unknown) { this.filters.push(p => `${ident(column)} >= ${p(value)}`); return this; }
  is(column: string, value: null) { if (value !== null) throw new Error('is() supports null only'); this.filters.push(() => `${ident(column)} is null`); return this; }
  not(column: string, operator: 'is', value: null) {
    if (operator !== 'is' || value !== null) throw new Error('not() supports is null only');
    this.filters.push(() => `${ident(column)} is not null`);
    return this;
  }
  in(column: string, values: readonly unknown[]) {
    this.filters.push(p => `${ident(column)}::text in (select jsonb_array_elements_text(${p(JSON.stringify(values.map(String)))}::jsonb))`);
    return this;
  }
  order(column: string, options: { ascending?: boolean } = {}) { this.orders.push(`${ident(column)} ${options.ascending === false ? 'desc' : 'asc'}`); return this; }
  limit(count: number) { this.limitCount = count; return this; }
  range(from: number, to: number) { this.offsetCount = from; this.limitCount = to - from + 1; return this; }
  single() { this.mode = 'single'; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }

  then<A = RestResult, B = never>(onFulfilled?: ((value: RestResult) => A | PromiseLike<A>) | null, onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return this.execute().then(onFulfilled, onRejected);
  }

  private async execute(): Promise<RestResult> {
    const params: unknown[] = [];
    const p = (value: unknown) => { params.push(value); return `$${params.length}`; };
    const table = `public.${ident(this.table)}`;
    const where = this.filters.length ? ` where ${this.filters.map(filter => filter(p)).join(' and ')}` : '';
    let sql: string;
    let kind: RestRequestLog['kind'] = this.op;
    if (this.op === 'select' && this.head) {
      kind = 'count';
      sql = `select count(*)::int as value from ${table}${where}`;
    } else if (this.op === 'select') {
      const order = this.orders.length ? ` order by ${this.orders.join(', ')}` : '';
      const limit = this.limitCount !== undefined ? ` limit ${this.limitCount}` : '';
      const offset = this.offsetCount !== undefined ? ` offset ${this.offsetCount}` : '';
      sql = `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as value from (select ${columnList(this.columns)} from ${table}${where}${order}${limit}${offset}) t`;
    } else {
      const columns = Object.keys(this.payload ?? {}).map(ident);
      const source = `jsonb_populate_record(null::${table}, ${p(JSON.stringify(this.payload ?? {}))}::jsonb)`;
      const write = this.op === 'insert'
        ? `insert into ${table}(${columns.join(', ')}) select ${columns.join(', ')} from ${source}${this.conflict ? ` on conflict (${this.conflict}) do nothing` : ''} returning *`
        : `update ${table} set (${columns.join(', ')}) = (select ${columns.join(', ')} from ${source})${where} returning *`;
      // No .select() after an upsert: PostgREST's return=minimal, so no RETURNING (no SELECT right needed).
      sql = this.conflict && this.returning === undefined
        ? `with w as (${write.replace(/ returning \*$/, '')}) select '[]'::jsonb as value`
        : `with w as (${write}) select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as value from (select ${columnList(this.returning ?? '*')} from w) t`;
    }
    this.client.log.push({ kind, target: this.table });
    try {
      const [row] = await runAs<{ value: unknown }>(this.client.db, this.client.persona, sql, params);
      if (kind === 'count') return { data: null, error: null, count: Number(row.value) };
      const rows = row.value as unknown[];
      if (this.mode === 'many') return { data: rows, error: null };
      if (rows.length > 1) return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' } };
      if (rows.length === 0 && this.mode === 'single') return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' } };
      return { data: rows[0] ?? null, error: null };
    } catch (cause) {
      const error = cause as { message?: string; code?: string };
      return { data: null, error: { message: error.message ?? String(cause), code: error.code } };
    }
  }
}

export class RestClient {
  readonly log: RestRequestLog[] = [];
  constructor(readonly db: PGlite, public persona: Persona) {}

  from(table: string) { return new RestQuery(this, table); }

  async rpc(name: string, args: Record<string, unknown> = {}): Promise<RestResult> {
    this.log.push({ kind: 'rpc', target: name });
    const params: unknown[] = [];
    const named = Object.entries(args).map(([key, value]) => {
      params.push(value);
      return `${ident(key)} => $${params.length}`;
    }).join(', ');
    try {
      const [meta] = (await this.db.query<{ retset: boolean }>(
        "select p.proretset as retset from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1 limit 1", [name])).rows;
      if (!meta) return { data: null, error: { message: `function public.${name} not found`, code: 'PGRST202' } };
      const sql = meta.retset
        ? `select coalesce(jsonb_agg(r), '[]'::jsonb) as value from public.${ident(name)}(${named}) r`
        : `select to_jsonb(public.${ident(name)}(${named})) as value`;
      const [row] = await runAs<{ value: unknown }>(this.db, this.persona, sql, params);
      return { data: row.value ?? null, error: null };
    } catch (cause) {
      const error = cause as { message?: string; code?: string };
      return { data: null, error: { message: error.message ?? String(cause), code: error.code } };
    }
  }

  /** Requests made, then cleared. */
  take(): RestRequestLog[] { return this.log.splice(0, this.log.length); }
}
