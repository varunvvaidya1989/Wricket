#!/usr/bin/env node
// Renders content/campaign.json into the media/ library (JPEG photos, carousels, Stories and MP4 Reels)
// with caption and alt-text sidecars, ready for the autopilot to publish.
//
//   node content/render.mjs                 render everything
//   node content/render.mjs --only <name>   render one item
//   node content/render.mjs --images-only   skip Reels
//
// Uses Playwright from the parent app's node_modules (already installed for e2e tests) and
// mp4-muxer from this package (npm install here once).
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
const imagesOnly = args.includes('--images-only');

const campaign = JSON.parse(await readFile(join(here, 'campaign.json'), 'utf8'));
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ttf': 'font/ttf' };
const dataUrl = async path => `data:${MIME[extname(path).toLowerCase()]};base64,${(await readFile(path)).toString('base64')}`;

const fontDir = resolve(root, '../../node_modules/@expo-google-fonts');
const fonts = [
  ['Space Grotesk', 600, 'space-grotesk/600SemiBold/SpaceGrotesk_600SemiBold.ttf'],
  ['Space Grotesk', 700, 'space-grotesk/700Bold/SpaceGrotesk_700Bold.ttf'],
  ['Inter', 400, 'inter/400Regular/Inter_400Regular.ttf'],
  ['Inter', 500, 'inter/500Medium/Inter_500Medium.ttf'],
  ['Inter', 600, 'inter/600SemiBold/Inter_600SemiBold.ttf'],
  ['IBM Plex Mono', 400, 'ibm-plex-mono/400Regular/IBMPlexMono_400Regular.ttf'],
  ['IBM Plex Mono', 500, 'ibm-plex-mono/500Medium/IBMPlexMono_500Medium.ttf'],
];
for (const [, , file] of fonts) if (!existsSync(join(fontDir, file))) throw new Error(`Font missing: ${file}. Run npm install in mobile/.`);

const pictures = { logo: await dataUrl(resolve(root, campaign.brand.logo)) };
const allSpecs = campaign.items.flatMap(item => [item, ...(item.slides ?? []), ...(item.scenes ?? [])]);
for (const spec of allSpecs) if (spec.photo && !pictures[spec.photo]) pictures[spec.photo] = await dataUrl(resolve(root, spec.photo));

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', error => console.error(`page error: ${error.message}`));
// WebCodecs needs a secure context, so the page is served from a routed https:// origin.
await page.route('https://render.local/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0;background:#000"></body></html>' }));
await page.goto('https://render.local/');
await page.addScriptTag({ path: require.resolve('mp4-muxer') });
await page.addScriptTag({ path: join(here, 'renderer.js') });
await page.evaluate(async payload => window.setup(payload), {
  fonts: await Promise.all(fonts.map(async ([family, weight, file]) => [family, weight, await dataUrl(join(fontDir, file))])),
  pictures,
});

const media = join(root, 'media');
const sidecars = async (base, item) => {
  if (item.caption) await writeFile(`${base}.txt`, `${item.caption}\n\n${item.hashtags ?? ''}`.trim() + '\n');
  if (item.alt) await writeFile(`${base}.alt.txt`, `${item.alt}\n`);
};
const jpeg = (spec, options) => page.evaluate(([s, o]) => window.renderImage(s, o), [spec, options]).then(b64 => Buffer.from(b64, 'base64'));

let count = 0;
for (const item of campaign.items) {
  if (only && item.name !== only) continue;
  const name = `${item.order}-${item.name}`;
  const sport = item.sport ?? 'multi';
  if (item.kind === 'IMAGE' || item.kind === 'STORIES') {
    const tall = item.kind === 'STORIES';
    const base = join(media, tall ? 'stories' : 'posts', name);
    await mkdir(dirname(base), { recursive: true });
    await writeFile(`${base}.jpg`, await jpeg(item, { h: tall ? 1920 : 1350, sport, tall }));
    if (!tall) await sidecars(base, item);
  } else if (item.kind === 'CAROUSEL') {
    const dir = join(media, 'carousels', name);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    for (const [index, slide] of item.slides.entries()) {
      const base = join(dir, String(index + 1).padStart(2, '0'));
      await writeFile(`${base}.jpg`, await jpeg({ sport, ...slide }, { h: 1350, sport, tall: false }));
      await writeFile(`${base}.alt.txt`, `${index === 0 ? item.alt : `${slide.headline.replace(/\*/g, '')} ${slide.body ?? ''}`.trim()}\n`);
    }
    await writeFile(join(dir, 'caption.txt'), `${item.caption}\n\n${item.hashtags ?? ''}`.trim() + '\n');
  } else if (item.kind === 'REELS') {
    const base = join(media, 'reels', name);
    await mkdir(dirname(base), { recursive: true });
    // Cover: the first scene, fully settled.
    await writeFile(`${base}.cover.jpg`, await jpeg({ sport, ...item.scenes[0] }, { h: 1920, sport, tall: true }));
    await sidecars(base, item);
    if (imagesOnly) { console.log(`  skipped video ${name}`); count += 1; continue; }
    const b64 = await page.evaluate(([scenes, o]) => window.encodeReel(scenes, o), [item.scenes.map(scene => ({ sport, ...scene })), { sport, sceneSeconds: 3 }]);
    await writeFile(`${base}.mp4`, Buffer.from(b64, 'base64'));
  }
  count += 1;
  console.log(`✓ ${item.kind.padEnd(8)} ${name}`);
}
await browser.close();
console.log(`Rendered ${count} item(s) into media/.`);
