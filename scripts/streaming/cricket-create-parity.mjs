#!/usr/bin/env node
// Cricket parity check for the badminton live video change (streaming-tester).
//
// Runs stream-create, stream-credentials and stream-end exactly as an older
// app calls them (cricket, no `sport` field) against two copies of the code:
// the committed one (git ref, default HEAD) and the working tree. Both use
// their own real store.mjs and cloudflare.mjs; only the Supabase client and
// Cloudflare's HTTP endpoint are recording stand-ins. The script compares,
// byte for byte, per scenario:
//   - the HTTP response (status, headers, body text),
//   - every Supabase request (table or RPC, builder calls and arguments),
//   - every Cloudflare request (method, URL, JSON body).
// No network, no hosted services. Exit code 1 on any difference.
//
// Usage (from mobile/): node scripts/streaming/cricket-create-parity.mjs [git-ref]

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const REF = process.argv[2] ?? 'HEAD';
const FILES = [
  'supabase/functions/_shared/streaming/cloudflare.mjs',
  'supabase/functions/_shared/streaming/constants.mjs',
  'supabase/functions/_shared/streaming/http.mjs',
  'supabase/functions/_shared/streaming/lifecycle.mjs',
  'supabase/functions/_shared/streaming/store.mjs',
  'supabase/functions/_shared/streaming/userFunction.mjs',
  'supabase/functions/stream-create/handler.mjs',
  'supabase/functions/stream-credentials/handler.mjs',
  'supabase/functions/stream-end/handler.mjs',
];

function materialise(ref) {
  const dir = mkdtempSync(join(tmpdir(), 'sportstage-parity-'));
  for (const file of FILES) {
    const content = execFileSync('git', ['show', `${ref}:./${file}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

async function load(base) {
  const url = file => pathToFileURL(join(base, file)).href;
  const [store, cloudflare, create, credentials, end] = await Promise.all([
    import(url('supabase/functions/_shared/streaming/store.mjs')),
    import(url('supabase/functions/_shared/streaming/cloudflare.mjs')),
    import(url('supabase/functions/stream-create/handler.mjs')),
    import(url('supabase/functions/stream-credentials/handler.mjs')),
    import(url('supabase/functions/stream-end/handler.mjs')),
  ]);
  return { store, cloudflare, create, credentials, end };
}

// ---------------------------------------------------------------------------
// Recording stand-ins
// ---------------------------------------------------------------------------

const MATCH = '00000000-0000-4000-8000-0000000000b1';
const USER = '00000000-0000-4000-8000-0000000000a1';
const OWNER = '00000000-0000-4000-8000-0000000000f1';
const STREAM = '00000000-0000-4000-8000-0000000000c1';
const INPUT = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
const NOW = new Date('2026-12-14T10:00:00.000Z');

function streamRow(overrides = {}) {
  return {
    id: STREAM, match_id: MATCH, sport: 'CRICKET', status: 'CREATED', visibility: 'TOURNAMENT', playback_url: null, replay_url: null,
    recording_id: null, provider_input_id: null, created_by: USER, billing_owner_id: OWNER, started_at: null, ended_at: null,
    created_at: '2026-12-14T09:00:00.000Z', status_changed_at: '2026-12-14T09:00:00.000Z', end_reason: null, end_note: null, ended_by: null,
    last_error_code: null, last_error_at: null, ...overrides,
  };
}

/**
 * A supabase-js lookalike: records each request and answers from `world`
 * (the scenario's database state). Responses carry every column; the code
 * under test picks what it selected.
 */
function fakeSupabase(world, log, who) {
  const answer = (target, ops) => {
    const names = ops.map(op => op[0]);
    const eq = Object.fromEntries(ops.filter(op => op[0] === 'eq').map(op => [op[1], op[2]]));
    if (target === 'rpc:can_stream_cricket_match') return { data: world.canStream, error: null };
    if (target === 'rpc:get_stream_billing_owner') return { data: world.billingOwner, error: null };
    if (target === 'rpc:get_stream_usage') return { data: [world.usage], error: null };
    if (target === 'matches') return { data: world.match, error: null };
    if (target !== 'match_streams') return { data: null, error: { message: `unexpected ${target}` } };
    if (names.includes('insert')) {
      if (world.active) return { data: null, error: { code: '23505', message: 'duplicate' } };
      const row = streamRow({ ...ops.find(op => op[0] === 'insert')[1] });
      world.rows.push(row);
      world.active = row;
      return { data: row, error: null };
    }
    if (names.includes('update')) {
      const row = world.rows.find(candidate => candidate.id === eq.id);
      if (!row) return { data: null, error: null };
      const statuses = ops.find(op => op[0] === 'in')?.[2];
      if (statuses && !statuses.includes(row.status)) return { data: null, error: null };
      Object.assign(row, ops.find(op => op[0] === 'update')[1]);
      return { data: { ...row }, error: null };
    }
    if (ops.some(op => op[0] === 'select' && op[2]?.head)) return { data: null, count: world.createdLastHour, error: null };
    if (eq.end_reason === 'ADMIN') return { data: world.blocked ? { id: 'blocked' } : null, error: null };
    if (eq.id) return { data: world.rows.find(row => row.id === eq.id) ?? null, error: null };
    if (eq.match_id) return { data: world.active ?? null, error: null };
    return { data: null, error: { message: 'unexpected match_streams query' } };
  };
  const builder = (target) => {
    const ops = [];
    const entry = { who, target, ops };
    log.push(entry);
    const proxy = new Proxy({}, {
      get(_object, property) {
        if (property === 'then') return (resolve, reject) => Promise.resolve(answer(target, ops)).then(resolve, reject);
        return (...args) => { ops.push([property, ...args]); return proxy; };
      },
    });
    return proxy;
  };
  return {
    from: table => builder(table),
    rpc: (name, args) => { const query = builder(`rpc:${name}`); log.at(-1).ops.push(['args', args]); return query; },
    auth: { getUser: async token => { log.push({ who, target: 'auth.getUser', ops: [['token', token]] }); return token === 'user-jwt' ? { data: { user: { id: USER } }, error: null } : { data: { user: null }, error: { status: 401 } }; } },
  };
}

function fakeFetch(log) {
  let inputs = 0;
  return async (url, init) => {
    log.push({ target: 'cloudflare', ops: [[init.method, url, init.body ? JSON.parse(init.body) : null]] });
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (init.method === 'POST') { inputs += 1; return json({ success: true, result: { uid: `${INPUT.slice(0, 30)}${inputs.toString().padStart(2, '0')}` } }); }
    if (init.method === 'GET') return json({ success: true, result: { rtmps: { url: 'rtmps://live.cloudflare.com:443/live/', streamKey: 'secret-key' } } });
    return json({ success: true, result: {} });
  };
}

// ---------------------------------------------------------------------------
// Scenarios: what an older cricket app sends
// ---------------------------------------------------------------------------

const baseWorld = () => ({
  canStream: true, match: { id: MATCH, status: 'IN_PROGRESS' }, billingOwner: OWNER, createdLastHour: 0, blocked: false, active: null, rows: [],
  usage: { allowance_minutes: 600, used_minutes: 100, remaining_minutes: 500, period_ends_at: '2027-01-01T00:00:00+00:00' },
});

const SCENARIOS = [
  { name: 'create PUBLIC', calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }]] },
  { name: 'create TOURNAMENT', calls: [['create', { matchId: MATCH, visibility: 'TOURNAMENT' }]] },
  { name: 'create FOLLOWERS', calls: [['create', { matchId: MATCH, visibility: 'FOLLOWERS' }]] },
  { name: 'create twice (idempotent)', calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }], ['create', { matchId: MATCH, visibility: 'TOURNAMENT' }]] },
  { name: 'create, credentials, end', calls: [['create', { matchId: MATCH, visibility: 'TOURNAMENT' }], ['credentials', { streamId: '$stream' }], ['end', { streamId: '$stream' }], ['end', { streamId: '$stream' }]] },
  { name: 'forbidden', world: { canStream: false }, calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }]] },
  { name: 'missing match', world: { match: null }, calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }]] },
  { name: 'finished match', world: { match: { id: MATCH, status: 'COMPLETED' } }, calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }]] },
  { name: 'abandoned match', world: { match: { id: MATCH, status: 'ABANDONED' } }, calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }]] },
  { name: 'moderation block', world: { blocked: true }, calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }]] },
  { name: 'no billing owner', world: { billingOwner: null }, calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }]] },
  { name: 'rate limited', world: { createdLastHour: 99 }, calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }]] },
  { name: 'out of minutes', world: { usage: { allowance_minutes: 600, used_minutes: 600, remaining_minutes: 0, period_ends_at: '2027-01-01T00:00:00+00:00' } }, calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }]] },
  { name: 'invalid matchId', calls: [['create', { matchId: 'nope', visibility: 'PUBLIC' }]] },
  { name: 'invalid visibility', calls: [['create', { matchId: MATCH, visibility: 'EVERYONE' }]] },
  { name: 'no token', calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }, null]] },
  { name: 'bad token', calls: [['create', { matchId: MATCH, visibility: 'PUBLIC' }, 'expired']] },
];

async function run(code, scenario) {
  const world = { ...baseWorld(), ...(scenario.world ?? {}) };
  const log = [];
  const service = fakeSupabase(world, log, 'service');
  const deps = {
    store: code.store.createStreamStore(service),
    auth: code.store.createUserAuth({ url: 'https://db.test', publicKey: 'publishable', createClient: () => fakeSupabase(world, log, 'user') }),
    cloudflare: code.cloudflare.createCloudflareStream({ accountId: 'acc', apiToken: 'token', customerCode: 'code1', fetcher: fakeFetch(log) }),
    log: (event, fields) => log.push({ target: 'log', ops: [[event, fields]] }),
    now: () => NOW,
  };
  const handlers = {
    create: code.create.createStreamCreateHandler(deps),
    credentials: code.credentials.createStreamCredentialsHandler(deps),
    end: code.end.createStreamEndHandler(deps),
  };
  const responses = [];
  let streamId;
  for (const [name, body, token = 'user-jwt'] of scenario.calls) {
    const payload = JSON.stringify(body).replace('"$stream"', JSON.stringify(streamId));
    const response = await handlers[name](new Request('https://example.test/functions/v1/x', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: payload,
    }));
    const text = await response.text();
    if (name === 'create' && response.ok) streamId = JSON.parse(text).stream.id;
    responses.push({ status: response.status, headers: [...response.headers.entries()], text });
  }
  return JSON.stringify({ responses, log }, null, 1);
}

/**
 * Intended, reviewed differences, removed from both outputs before
 * comparing (the ref may already contain an earlier one) (and listed in the output). The service role now also selects
 * sport_scoring_match_id: invisible to clients, but it means the functions
 * must be deployed after 20261216090000_streaming_racquet_sports.sql is applied.
 */
const KNOWN_DIFFERENCES = [
  { what: 'STREAM_ROW_COLUMNS selects sport_scoring_match_id (server side only)', from: 'id, match_id, sport_scoring_match_id, sport, ', to: 'id, match_id, sport, ' },
  // YouTube streaming (20261217090000_youtube_streaming.sql): the service role
  // also reads the provider and YouTube columns. Cloudflare rows carry the
  // defaults, and toMatchStream adds nothing for them (checked by the
  // response comparison, which is not normalised).
  {
    what: 'STREAM_ROW_COLUMNS also selects provider and the YouTube columns (server side only)',
    from: ', last_error_at, provider, youtube_video_id, youtube_stream_id, youtube_channel_kind, youtube_channel_title, youtube_embeddable, youtube_latency, burned_in_score, youtube_connection_id, youtube_made_for_kids',
    to: ', last_error_at',
  },
];
const normalise = text => KNOWN_DIFFERENCES.reduce((result, known) => result.split(known.from).join(known.to), text);

const before = materialise(REF);
let failures = 0;
try {
  const [old, current] = [await load(before), await load(ROOT)];
  for (const scenario of SCENARIOS) {
    const [a, b] = [normalise(await run(old, scenario)), normalise(await run(current, scenario))];
    if (a === b) {
      console.log(`same     ${scenario.name}`);
    } else {
      failures += 1;
      console.log(`DIFFERS  ${scenario.name}`);
      const left = a.split('\n');
      const right = b.split('\n');
      const index = left.findIndex((line, i) => line !== right[i]);
      console.log(`  first difference at line ${index + 1}:\n  ${REF}: ${left[index]}\n  tree: ${right[index]}`);
    }
  }
} finally {
  rmSync(before, { recursive: true, force: true });
}
console.log(`\nKnown, intended differences ignored:\n${KNOWN_DIFFERENCES.map(known => `  - ${known.what}`).join('\n')}`);
console.log(failures ? `\n${failures} of ${SCENARIOS.length} cricket scenarios differ from ${REF}.` : `\nAll ${SCENARIOS.length} cricket scenarios are byte-identical to ${REF}.`);
process.exitCode = failures ? 1 : 0;
