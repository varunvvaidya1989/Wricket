import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInstagramClient } from '../src/instagram.mjs';
import { buildCaption, scanLibrary } from '../src/library.mjs';
import { dueSlot, latestSlot, upcomingSlots, validateSlots } from '../src/schedule.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const IST = 'Asia/Kolkata';
const slots = [{ days: ['mon', 'wed', 'fri'], time: '19:00' }, { days: ['sat'], time: '10:00' }];
// 2026-11-30 is a Monday. 13:30Z = 19:00 IST.
const at = iso => new Date(iso);

describe('schedule', () => {
  it('finds the most recent slot in the configured time zone', () => {
    assert.equal(latestSlot(at('2026-11-30T13:30:00Z'), slots, IST), '2026-11-30 19:00');
    assert.equal(latestSlot(at('2026-11-30T13:29:00Z'), slots, IST), '2026-11-28 10:00');
  });

  it('publishes once per slot and only inside the grace window', () => {
    const base = { slots, timeZone: IST, graceHours: 6 };
    assert.equal(dueSlot({ ...base, now: at('2026-11-30T14:00:00Z'), lastSlot: '2026-11-28 10:00' }), '2026-11-30 19:00');
    assert.equal(dueSlot({ ...base, now: at('2026-11-30T14:00:00Z'), lastSlot: '2026-11-30 19:00' }), null);
    assert.equal(dueSlot({ ...base, now: at('2026-11-30T20:00:00Z'), lastSlot: '2026-11-28 10:00' }), null, 'missed by more than 6h');
    assert.equal(dueSlot({ ...base, now: at('2026-11-30T14:00:00Z'), lastSlot: null }), '2026-11-30 19:00');
  });

  it('lists upcoming slots in order', () => {
    assert.deepEqual(upcomingSlots(at('2026-11-30T14:00:00Z'), slots, IST, 3), ['2026-12-02 19:00', '2026-12-04 19:00', '2026-12-05 10:00']);
  });

  it('rejects malformed slots', () => {
    assert.throws(() => validateSlots([{ time: '7pm' }]), /HH:MM/);
    assert.throws(() => validateSlots([{ days: ['monday'], time: '19:00' }]), /Slot day/);
  });
});

describe('captions', () => {
  const config = { hashtags: '#SportStage #ScoringApp', captions: { IMAGE: ['First', 'Second'] }, maxHashtags: 5 };

  it('prefers the sidecar caption and keeps its own hashtags', () => {
    assert.equal(buildCaption({ kind: 'IMAGE', name: 'a', caption: 'Hello #Cricket' }, config), 'Hello #Cricket');
  });

  it('rotates templates and appends default hashtags', () => {
    assert.equal(buildCaption({ kind: 'IMAGE', name: 'a', caption: '' }, config, 1), 'Second\n\n#SportStage #ScoringApp');
  });

  it('enforces the 5-hashtag cap and skips Story captions', () => {
    assert.throws(() => buildCaption({ kind: 'IMAGE', name: 'a', caption: '#a #b #c #d #e #f' }, config), /limit is 5/);
    assert.equal(buildCaption({ kind: 'STORIES', name: 's', caption: 'ignored' }, config), '');
  });
});

describe('library', () => {
  async function library(files) {
    const dir = await mkdtemp(join(tmpdir(), 'ig-autopilot-'));
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content);
    }
    return dir;
  }

  it('builds an ordered queue with sidecars, covers and carousels', async () => {
    const dir = await library({
      'media/posts/020-photo.jpg': 'jpeg-a',
      'media/posts/020-photo.txt': 'Caption A',
      'media/posts/020-photo.alt.txt': 'Alt A',
      'media/posts/020-photo.json': '{"collaborators":["club"]}',
      'media/reels/010-reel.mp4': 'mp4',
      'media/reels/010-reel.cover.jpg': 'cover',
      'media/carousels/030-set/01.jpg': 'one',
      'media/carousels/030-set/02.jpg': 'two',
      'media/carousels/030-set/caption.txt': 'Set caption',
      'media/stories/040-story.jpg': 'story',
    });
    const items = await scanLibrary(dir);
    assert.deepEqual(items.map(item => [item.name, item.kind]), [['010-reel.mp4', 'REELS'], ['020-photo.jpg', 'IMAGE'], ['030-set', 'CAROUSEL'], ['040-story.jpg', 'STORIES']]);
    assert.equal(items[0].cover.rel, 'media/reels/010-reel.cover.jpg');
    assert.equal(items[1].caption, 'Caption A');
    assert.equal(items[1].files[0].altText, 'Alt A');
    assert.deepEqual(items[1].meta.collaborators, ['club']);
    assert.equal(items[2].files.length, 2);
    assert.equal(items[2].caption, 'Set caption');
  });

  it('identifies items by content, so renaming does not repost', async () => {
    const a = await scanLibrary(await library({ 'media/posts/a.jpg': 'same bytes' }));
    const b = await scanLibrary(await library({ 'media/posts/b.jpg': 'same bytes' }));
    assert.equal(a[0].id, b[0].id);
  });

  it('rejects PNGs and undersized carousels', async () => {
    await assert.rejects(scanLibrary(await library({ 'media/posts/a.png': 'x' })), /only accepts JPEG/);
    await assert.rejects(scanLibrary(await library({ 'media/carousels/set/01.jpg': 'x' })), /2–10/);
  });
});

describe('instagram client', () => {
  function fakeFetch(handler) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const u = new URL(url);
      const params = Object.fromEntries(init.body ? new URLSearchParams(init.body) : u.searchParams);
      calls.push({ method: init.method ?? 'GET', path: u.pathname, params });
      const result = handler({ method: init.method ?? 'GET', path: u.pathname, params });
      return { ok: !result.error, status: result.error ? 400 : 200, json: async () => result };
    };
    return { calls, fetchImpl };
  }
  const options = fetchImpl => ({ accessToken: 't', userId: '42', fetchImpl, pollMs: 0 });

  it('creates, waits for and publishes a photo with collaborators', async () => {
    const { calls, fetchImpl } = fakeFetch(({ method, path }) => {
      if (method === 'POST' && path.endsWith('/42/media')) return { id: 'c1' };
      if (path.endsWith('/c1')) return { status_code: 'FINISHED' };
      if (path.endsWith('/media_publish')) return { id: 'm1' };
      if (path.endsWith('/m1')) return { permalink: 'https://instagram.com/p/x' };
      return { error: { message: 'unexpected' } };
    });
    const result = await createInstagramClient(options(fetchImpl)).publish({
      kind: 'IMAGE', caption: 'Hi', media: [{ url: 'https://cdn/x.jpg', altText: 'Alt' }], meta: { collaborators: ['club'] },
    });
    assert.deepEqual(result, { id: 'm1', permalink: 'https://instagram.com/p/x' });
    assert.equal(calls[0].params.image_url, 'https://cdn/x.jpg');
    assert.equal(calls[0].params.alt_text, 'Alt');
    assert.equal(calls[0].params.collaborators, '["club"]');
    assert.equal(calls.find(call => call.path.endsWith('/media_publish')).params.creation_id, 'c1');
  });

  it('retries without alt_text when the API rejects it', async () => {
    let attempts = 0;
    const { calls, fetchImpl } = fakeFetch(({ method, path, params }) => {
      if (method === 'POST' && path.endsWith('/42/media')) {
        attempts += 1;
        return params.alt_text ? { error: { message: 'Invalid parameter', code: 100 } } : { id: 'c1' };
      }
      if (path.endsWith('/c1')) return { status_code: 'FINISHED' };
      if (path.endsWith('/media_publish')) return { id: 'm1' };
      return {};
    });
    await createInstagramClient(options(fetchImpl)).publish({ kind: 'IMAGE', caption: '', media: [{ url: 'u.jpg', altText: 'Alt' }] });
    assert.equal(attempts, 2);
    assert.equal(calls[1].params.alt_text, undefined);
  });

  it('builds carousels from child containers and sends Reels with a cover', async () => {
    let n = 0;
    const { calls, fetchImpl } = fakeFetch(({ method, path }) => {
      if (method === 'POST' && path.endsWith('/42/media')) return { id: `c${++n}` };
      if (method === 'GET' && /\/c\d+$/.test(path)) return { status_code: 'FINISHED' };
      if (path.endsWith('/media_publish')) return { id: 'm' };
      return {};
    });
    const client = createInstagramClient(options(fetchImpl));
    await client.publish({ kind: 'CAROUSEL', caption: 'Swipe', media: [{ url: 'a.jpg' }, { url: 'b.mp4' }] });
    const creates = calls.filter(call => call.method === 'POST' && call.path.endsWith('/42/media'));
    assert.equal(creates[0].params.is_carousel_item, 'true');
    assert.equal(creates[1].params.media_type, 'VIDEO');
    assert.equal(creates[2].params.media_type, 'CAROUSEL');
    assert.equal(creates[2].params.children, 'c1,c2');

    await client.publish({ kind: 'REELS', caption: 'Go', media: [{ url: 'r.mp4' }], coverUrl: 'cover.jpg' });
    const reel = calls.filter(call => call.method === 'POST' && call.path.endsWith('/42/media')).at(-1);
    assert.equal(reel.params.media_type, 'REELS');
    assert.equal(reel.params.cover_url, 'cover.jpg');
  });

  it('surfaces container errors', async () => {
    const { fetchImpl } = fakeFetch(({ method, path }) => {
      if (method === 'POST') return { id: 'c1' };
      if (path.endsWith('/c1')) return { status_code: 'ERROR', status: 'Unsupported aspect ratio' };
      return {};
    });
    await assert.rejects(createInstagramClient(options(fetchImpl)).publish({ kind: 'IMAGE', caption: '', media: [{ url: 'x.jpg' }] }), /Unsupported aspect ratio/);
  });
});

describe('campaign content', async () => {
  const campaign = JSON.parse(await readFile(join(root, 'content', 'campaign.json'), 'utf8'));

  for (const item of campaign.items) {
    it(`${item.order}-${item.name} is publishable`, () => {
      assert.match(item.order, /^\d{3}$/);
      if (item.kind === 'STORIES') return;
      const caption = `${item.caption}\n\n${item.hashtags}`;
      const tags = caption.match(/#[\p{L}\p{N}_]+/gu) ?? [];
      assert.ok(caption.length <= 2200, 'caption within 2,200 characters');
      assert.ok(tags.length >= 3 && tags.length <= 5, `3–5 hashtags, found ${tags.length}`);
      assert.ok(tags.includes('#SportStage'), 'brand hashtag present');
      assert.ok(item.alt && item.alt.length <= 1000, 'alt text present');
      if (item.kind === 'CAROUSEL') assert.ok(item.slides.length >= 2 && item.slides.length <= 10);
      if (item.kind === 'REELS') assert.ok(item.scenes.length >= 2);
    });
  }

  it('orders items uniquely', () => {
    const orders = campaign.items.map(item => item.order);
    assert.equal(new Set(orders).size, orders.length);
  });
});
