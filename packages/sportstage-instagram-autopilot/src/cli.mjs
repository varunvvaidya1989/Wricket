#!/usr/bin/env node
// SportStage Instagram autopilot.
//
//   node src/cli.mjs plan                 show the queue and when each item will go out
//   node src/cli.mjs run [--dry-run]      publish the next item if a posting slot is due (run this hourly)
//   node src/cli.mjs post <name>          publish one library item right now
//   node src/cli.mjs check                verify Instagram credentials, publishing quota and storage
//   node src/cli.mjs refresh-token        extend the long-lived Instagram token (do this monthly)
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInstagramClient } from './instagram.mjs';
import { buildCaption, scanLibrary } from './library.mjs';
import { dueSlot, upcomingSlots, validateSlots } from './schedule.mjs';
import { createMediaHost } from './storage.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const statePath = join(root, 'state', 'published.json');
for (const file of ['.env.local', '.env']) if (existsSync(join(root, file))) process.loadEnvFile(join(root, file));

const [command = 'plan', ...args] = process.argv.slice(2);
const flag = name => args.includes(`--${name}`);
const option = name => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : undefined; };

const config = JSON.parse(await readFile(join(root, 'autopilot.config.json'), 'utf8'));
validateSlots(config.slots);
const now = option('now') ? new Date(option('now')) : new Date();

async function loadState() {
  return existsSync(statePath) ? JSON.parse(await readFile(statePath, 'utf8')) : { lastSlot: null, published: {} };
}
async function saveState(state) {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

// Instagram-login tokens (IGAA…) use graph.instagram.com; Facebook-login tokens (EAA…),
// which Meta's unified login can also issue, use graph.facebook.com.
const graphHost = token => process.env.IG_GRAPH_HOST || (token?.startsWith('EAA') ? 'graph.facebook.com' : config.instagram?.host);
const instagram = () => createInstagramClient({
  accessToken: process.env.IG_ACCESS_TOKEN,
  userId: process.env.IG_USER_ID,
  host: graphHost(process.env.IG_ACCESS_TOKEN),
  version: process.env.IG_API_VERSION || config.instagram?.version,
});
const mediaHost = () => createMediaHost({
  supabaseUrl: process.env.SUPABASE_URL,
  serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
  mediaBaseUrl: process.env.MEDIA_BASE_URL,
  ...config.storage,
});

async function pending(state) {
  const library = await scanLibrary(root);
  return library.filter(item => !state.published[item.id]);
}

async function publish(item, state, { dryRun, slot }) {
  const rotation = Object.values(state.published).filter(entry => entry.kind === item.kind).length;
  const caption = buildCaption(item, config, rotation);
  console.log(`→ ${item.kind} "${item.name}" (${item.files.length} file${item.files.length > 1 ? 's' : ''})`);
  if (caption) console.log(`  caption: ${caption.replace(/\n+/g, ' / ')}`);
  if (dryRun) { console.log('  dry run: nothing uploaded or published.'); return; }

  const host = mediaHost();
  await host.ensureBucket();
  const media = [];
  for (const file of item.files) media.push({ url: await host.publicUrl(file.rel, file.path), altText: file.altText });
  const coverUrl = item.cover ? await host.publicUrl(item.cover.rel, item.cover.path) : undefined;
  const result = await instagram().publish({ kind: item.kind, caption, media, coverUrl, meta: item.meta });

  state.published[item.id] = { name: item.name, kind: item.kind, mediaId: result.id, permalink: result.permalink, slot: slot ?? null, publishedAt: new Date().toISOString() };
  if (slot) state.lastSlot = slot;
  await saveState(state);
  console.log(`  published: ${result.permalink ?? result.id}`);
}

async function main() {
  const state = await loadState();
  if (command === 'plan') {
    const queue = await pending(state);
    const slots = upcomingSlots(now, config.slots, config.timeZone, queue.length);
    console.log(`${queue.length} queued, ${Object.keys(state.published).length} published. Times are ${config.timeZone}.`);
    queue.forEach((item, index) => console.log(`  ${slots[index] ?? '—'}  ${item.kind.padEnd(8)}  ${item.name}${item.caption || item.kind === 'STORIES' ? '' : '  (template caption)'}`));
    if (!queue.length) console.log('  Add photos/videos under media/ to fill the queue.');
    return;
  }
  if (command === 'run') {
    const slot = dueSlot({ now, slots: config.slots, timeZone: config.timeZone, lastSlot: state.lastSlot, graceHours: config.graceHours });
    if (!slot) { console.log('No posting slot due right now.'); return; }
    const [next] = await pending(state);
    if (!next) { console.log(`Slot ${slot} is due but the queue is empty. Add media under media/.`); return; }
    console.log(`Slot ${slot} (${config.timeZone}) is due.`);
    await publish(next, state, { dryRun: flag('dry-run'), slot });
    return;
  }
  if (command === 'post') {
    const name = args.find(arg => !arg.startsWith('--'));
    const item = (await pending(state)).find(entry => entry.name === name || entry.name.replace(/\.[^.]+$/, '') === name);
    if (!item) throw new Error(`No unpublished library item named "${name}". Run "plan" to see names.`);
    await publish(item, state, { dryRun: flag('dry-run') });
    return;
  }
  if (command === 'check') {
    const client = instagram();
    const account = await client.account();
    console.log(`Instagram: @${account.username} (${account.account_type}, id ${account.user_id})`);
    const limit = await client.publishingLimit();
    const quota = limit.data?.[0];
    if (quota) console.log(`Publishing quota: ${quota.quota_usage} of ${quota.config?.quota_total} used in the last 24h`);
    await mediaHost().ensureBucket();
    console.log('Media storage: ready');
    return;
  }
  if (command === 'refresh-token') {
    const { access_token: token, expires_in: seconds } = await instagram().refreshToken();
    console.log(`New token valid for ${Math.round(seconds / 86400)} days. Replace IG_ACCESS_TOKEN with:\n${token}`);
    return;
  }
  throw new Error(`Unknown command "${command}". Use plan, run, post, check or refresh-token.`);
}

main().catch(error => { console.error(`✗ ${error.message}`); process.exitCode = 1; });
