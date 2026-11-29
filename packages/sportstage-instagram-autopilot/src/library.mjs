// Scans the media/ library and turns it into an ordered queue of Instagram posts.
//
//   media/posts/<name>.jpg              → feed photo   (a video here becomes a Reel)
//   media/reels/<name>.mp4|mov          → Reel         (optional <name>.cover.jpg)
//   media/stories/<name>.jpg|mp4        → Story
//   media/carousels/<set>/*             → carousel of 2–10 photos/videos (caption.txt, meta.json in the folder)
//
// Optional sidecars next to a file: <name>.txt (caption), <name>.alt.txt (alt text) and
// <name>.json ({ "collaborators": ["username"], "locationId": "<facebook place id>" }).
// Order: by file/folder name across all folders, so prefix with 010-, 020-, … to control it.
// Instagram's API only accepts JPEG photos, so PNGs are rejected with a clear message.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';

const IMAGE = new Set(['.jpg', '.jpeg']);
const VIDEO = new Set(['.mp4', '.mov']);
const extension = name => extname(name).toLowerCase();
const isMedia = name => (IMAGE.has(extension(name)) || VIDEO.has(extension(name)) || extension(name) === '.png') && !/\.cover\.[^.]+$/i.test(name);
export const isVideo = name => VIDEO.has(extension(name));
const stem = path => path.slice(0, -extname(path).length);
const toPosix = path => path.replaceAll('\\', '/');

async function mediaFiles(dir) {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries.filter(entry => entry.isFile() && isMedia(entry.name)).map(entry => join(dir, entry.name)).sort();
  const png = files.find(file => extension(file) === '.png');
  if (png) throw new Error(`${basename(png)}: Instagram's API only accepts JPEG photos. Save it as .jpg.`);
  return files;
}

async function readOptional(path) {
  return path && existsSync(path) ? (await readFile(path, 'utf8')).trim() : '';
}

async function readMeta(path) {
  const text = await readOptional(path);
  if (!text) return {};
  const meta = JSON.parse(text);
  if (meta.collaborators && (!Array.isArray(meta.collaborators) || meta.collaborators.length > 3)) {
    throw new Error(`${basename(path)}: "collaborators" must be a list of up to 3 Instagram usernames.`);
  }
  return meta;
}

async function fingerprint(paths) {
  const hash = createHash('sha256');
  for (const path of paths) hash.update(await readFile(path));
  return hash.digest('hex').slice(0, 24);
}

async function describe(root, { kind, files, captionPath, metaPath, name }) {
  const coverPath = kind === 'REELS' ? ['.cover.jpg', '.cover.jpeg'].map(ext => stem(files[0]) + ext).find(existsSync) : undefined;
  return {
    id: await fingerprint(files),
    name,
    kind,
    files: await Promise.all(files.map(async file => ({
      path: file,
      rel: toPosix(relative(root, file)),
      altText: IMAGE.has(extension(file)) ? await readOptional(`${stem(file)}.alt.txt`) : '',
    }))),
    cover: coverPath ? { path: coverPath, rel: toPosix(relative(root, coverPath)) } : null,
    caption: await readOptional(captionPath),
    meta: await readMeta(metaPath),
  };
}

const single = (kind, file) => ({ kind, files: [file], captionPath: `${stem(file)}.txt`, metaPath: `${stem(file)}.json`, name: basename(file) });

export async function scanLibrary(root) {
  const media = join(root, 'media');
  const specs = [];
  for (const file of await mediaFiles(join(media, 'posts'))) specs.push(single(isVideo(file) ? 'REELS' : 'IMAGE', file));
  for (const file of await mediaFiles(join(media, 'reels'))) {
    if (!isVideo(file)) throw new Error(`media/reels only takes .mp4/.mov videos: ${basename(file)}`);
    specs.push(single('REELS', file));
  }
  for (const file of await mediaFiles(join(media, 'stories'))) specs.push(single('STORIES', file));
  const carousels = join(media, 'carousels');
  if (existsSync(carousels)) {
    const folders = (await readdir(carousels, { withFileTypes: true })).filter(entry => entry.isDirectory());
    for (const folder of folders) {
      const dir = join(carousels, folder.name);
      const files = await mediaFiles(dir);
      if (files.length < 2 || files.length > 10) throw new Error(`Carousel "${folder.name}" needs 2–10 photos/videos, found ${files.length}.`);
      specs.push({ kind: 'CAROUSEL', files, captionPath: join(dir, 'caption.txt'), metaPath: join(dir, 'meta.json'), name: folder.name });
    }
  }
  for (const spec of specs) {
    for (const file of spec.files) {
      const { size } = await stat(file);
      const limit = isVideo(file) ? 300 * 1024 * 1024 : 8 * 1024 * 1024;
      if (size > limit) throw new Error(`${basename(file)} is ${(size / 1024 / 1024).toFixed(1)} MB; Instagram allows ${limit / 1024 / 1024} MB.`);
    }
  }
  const items = await Promise.all(specs.map(spec => describe(root, spec)));
  return items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.kind.localeCompare(b.kind));
}

/** Caption = sidecar text, else the next rotating template for that kind, plus default hashtags. */
export function buildCaption(item, config, rotation = 0) {
  if (item.kind === 'STORIES') return ''; // Instagram doesn't show captions on Stories.
  const templates = config.captions?.[item.kind] ?? [];
  const body = item.caption || templates[rotation % Math.max(templates.length, 1)] || '';
  const hashtags = /#[\p{L}\p{N}_]/u.test(body) ? '' : (config.hashtags ?? '');
  const caption = [body.trim(), hashtags.trim()].filter(Boolean).join('\n\n');
  const tags = (caption.match(/#[\p{L}\p{N}_]+/gu) ?? []).length;
  const maxTags = config.maxHashtags ?? 5;
  if (caption.length > 2200) throw new Error(`Caption for ${item.name} is ${caption.length} characters; Instagram allows 2,200.`);
  if (tags > maxTags) throw new Error(`Caption for ${item.name} has ${tags} hashtags; the limit is ${maxTags} (Instagram caps posts at 5).`);
  return caption;
}
