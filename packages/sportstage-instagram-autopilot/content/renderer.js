// Runs inside a headless browser page. Draws SportStage graphics on a canvas and
// encodes Reels with WebCodecs (H.264 + AAC MP4). Colours mirror lib/theme/colors.ts.

const C = { bg: '#0B100E', surface: '#141D18', raised: '#1C2821', border: '#2B3931', text: '#EEF2ED', muted: '#AFBDB3', dim: '#93A398', ink: '#080B09' };
const ACCENT = { multi: '#5FE38A', cricket: '#5FE38A', badminton: '#3DD9D6', tennis: '#E8C468', padel: '#FF6A3D', 'table-tennis': '#E0394B', pickleball: '#B785FF' };
const F = { head: '"Space Grotesk"', body: 'Inter', mono: '"IBM Plex Mono"' };
const W = 1080;
const PAD = 88;
const images = {};

window.setup = async ({ fonts, pictures }) => {
  for (const [family, weight, url] of fonts) document.fonts.add(await new FontFace(family, `url(${url})`, { weight: String(weight) }).load());
  for (const [key, url] of Object.entries(pictures)) {
    images[key] = await new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = url; });
  }
};

const ease = t => 1 - Math.pow(1 - Math.min(Math.max(t, 0), 1), 3);
const hexA = (hex, a) => `${hex}${Math.round(a * 255).toString(16).padStart(2, '0')}`;

function roundRect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); }

/** Split "Score your *box cricket* match" into words tagged with highlight. */
function words(text) {
  const out = [];
  let previous = '';
  text.split(/(\*[^*]+\*)/).filter(Boolean).forEach(part => {
    const hi = part.startsWith('*');
    const text = part.replace(/\*/g, '');
    // Text touching the previous part with no space ("*tournament*?") joins the previous word.
    const glued = out.length && previous && !/\s$/.test(previous) && !/^\s/.test(text);
    text.split(/\s+/).filter(Boolean).forEach((word, index) => {
      if (index === 0 && glued) out[out.length - 1].word += word;
      else out.push({ word, hi });
    });
    previous = text;
  });
  return out;
}

function wrap(ctx, items, maxWidth) {
  const lines = [];
  let line = [];
  let width = 0;
  const space = ctx.measureText(' ').width;
  for (const item of items) {
    const w = ctx.measureText(item.word).width;
    if (line.length && width + space + w > maxWidth) { lines.push(line); line = []; width = 0; }
    width += (line.length ? space : 0) + w;
    line.push(item);
  }
  if (line.length) lines.push(line);
  return lines;
}

function drawWords(ctx, lines, x, y, lineHeight, accent, color) {
  const space = ctx.measureText(' ').width;
  lines.forEach((line, index) => {
    let cx = x;
    for (const { word, hi } of line) {
      // Trailing punctuation on a highlighted word is drawn in the base colour.
      const [, core, tail] = hi ? word.match(/^(.*?)([?!.,:]*)$/) : [null, word, ''];
      ctx.fillStyle = hi ? accent : color; ctx.fillText(core, cx, y + index * lineHeight);
      if (tail) { ctx.fillStyle = color; ctx.fillText(tail, cx + ctx.measureText(core).width, y + index * lineHeight); }
      cx += ctx.measureText(word).width + space;
    }
  });
  return y + lines.length * lineHeight;
}

function background(ctx, h, sport, accent, time) {
  ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, h);
  const drift = Math.sin(time * 0.6) * 40;
  const glow = ctx.createRadialGradient(W * 0.85 + drift, h * 0.12, 0, W * 0.85 + drift, h * 0.12, W * 0.9);
  glow.addColorStop(0, hexA(accent, 0.22)); glow.addColorStop(1, hexA(accent, 0));
  ctx.fillStyle = glow; ctx.fillRect(0, 0, W, h);
  // Faint field markings, per sport.
  ctx.save(); ctx.strokeStyle = hexA(C.text, 0.06); ctx.lineWidth = 4;
  const top = h * 0.55; const bottom = h + 40;
  if (sport === 'cricket') {
    ctx.beginPath(); ctx.ellipse(W / 2, h * 0.95, W * 0.75, h * 0.42, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeRect(W / 2 - 70, top + 60, 140, bottom - top); ctx.beginPath(); ctx.moveTo(W / 2 - 130, top + 150); ctx.lineTo(W / 2 + 130, top + 150); ctx.stroke();
  } else if (sport === 'multi') {
    for (let r = 160; r < 900; r += 150) { ctx.beginPath(); ctx.arc(W * 0.9, h * 0.92, r, 0, Math.PI * 2); ctx.stroke(); }
  } else {
    ctx.strokeRect(120, top, W - 240, bottom - top); ctx.beginPath();
    ctx.moveTo(120, top + 180); ctx.lineTo(W - 120, top + 180); ctx.moveTo(W / 2, top + 180); ctx.lineTo(W / 2, bottom);
    ctx.moveTo(190, top); ctx.lineTo(190, bottom); ctx.moveTo(W - 190, top); ctx.lineTo(W - 190, bottom); ctx.stroke();
  }
  ctx.restore();
}

/** Draws one frame of a card. `p` is entrance progress (1 = settled), used by Reels. */
function card(ctx, spec, options) {
  // Measure with nothing drawn (p far below 0), then use the roomiest layout that fits.
  const limit = options.tall ? options.h - 380 : options.h - PAD;
  let level = 0;
  while (level < 3 && layout(ctx, spec, { ...options, p: -10, level }) > limit) level += 1;
  return layout(ctx, spec, { ...options, level });
}

function layout(ctx, spec, { h, sport, tall, p = 1, time = 0, level = 0 }) {
  const k = [1, 0.9, 0.8, 0.72][level];
  const accent = ACCENT[spec.sport ?? sport] ?? ACCENT.multi;
  background(ctx, h, spec.sport ?? sport, accent, time);
  const maxW = W - PAD * 2 - (tall ? 60 : 0);
  const enter = (start, fn) => {
    const k = ease((p - start) / 0.25);
    if (k <= 0) return;
    ctx.save(); ctx.globalAlpha = k; ctx.translate(0, (1 - k) * 46); fn(); ctx.restore();
  };

  // Brand bar.
  const top = tall ? 210 : PAD;
  if (images.logo) ctx.drawImage(images.logo, PAD, top, 64, 64);
  ctx.fillStyle = C.text; ctx.font = `600 36px ${F.head}`; ctx.textBaseline = 'middle'; ctx.fillText('SportStage', PAD + 84, top + 33);
  ctx.textBaseline = 'alphabetic';

  let y = top + 150;
  if (spec.photo && images[spec.photo]) {
    const img = images[spec.photo]; const ph = Math.round((tall ? 560 : 430) * k);
    enter(0, () => {
      ctx.save(); roundRect(ctx, PAD, y, W - PAD * 2, ph, 36); ctx.clip();
      const scale = Math.max((W - PAD * 2) / img.width, ph / img.height);
      const zoom = 1 + (tall ? time * 0.01 : 0);
      const iw = img.width * scale * zoom; const ih = img.height * scale * zoom;
      ctx.drawImage(img, PAD + (W - PAD * 2 - iw) / 2, y + (ph - ih) / 2, iw, ih);
      const fade = ctx.createLinearGradient(0, y + ph * 0.55, 0, y + ph); fade.addColorStop(0, hexA(C.bg, 0)); fade.addColorStop(1, hexA(C.bg, 0.6));
      ctx.fillStyle = fade; ctx.fillRect(PAD, y, W - PAD * 2, ph); ctx.restore();
    });
    y += ph + 70 * k;
  } else if (tall) y += 180;

  if (spec.kicker) {
    enter(0.02, () => {
      ctx.fillStyle = accent; ctx.fillRect(PAD, y - 26, 44, 6);
      ctx.font = `500 30px ${F.mono}`; ctx.letterSpacing = '4px'; ctx.fillText(spec.kicker.toUpperCase(), PAD + 62, y - 14); ctx.letterSpacing = '0px';
    });
    y += 62;
  }

  // Headline: largest size that fits in 3–4 lines.
  let size = Math.round((tall ? 118 : 108) * k);
  const items = words(spec.headline);
  let lines;
  for (;; size -= 4) {
    ctx.font = `700 ${size}px ${F.head}`;
    lines = wrap(ctx, items, maxW);
    if ((lines.length <= (spec.photo ? 3 : 4) && lines.every(l => ctx.measureText(l.map(i => i.word).join(' ')).width <= maxW)) || size < 56) break;
  }
  const lh = size * 1.04;
  enter(0.06, () => { ctx.font = `700 ${size}px ${F.head}`; ctx.letterSpacing = '-2px'; drawWords(ctx, lines, PAD, y + size * 0.8, lh, accent, C.text); ctx.letterSpacing = '0px'; });
  y += lines.length * lh + 44 * k;

  if (spec.body) {
    const bs = Math.round(40 * Math.max(k, 0.85)); const bl = bs * 1.4;
    ctx.font = `400 ${bs}px ${F.body}`;
    const bodyLines = wrap(ctx, words(spec.body.replace(/\*/g, '')), maxW);
    enter(0.16, () => { ctx.font = `400 ${bs}px ${F.body}`; drawWords(ctx, bodyLines, PAD, y + bs * 0.85, bl, C.muted, C.muted); });
    y += bodyLines.length * bl + 40 * k;
  }

  if (spec.list) {
    const rowH = Math.round((spec.list.length > 4 ? 70 : 84) * Math.max(k, 0.85));
    const lettered = spec.list.every(entry => /^[A-Z] · /.test(entry));
    spec.list.forEach((entry, index) => enter(0.2 + index * 0.05, () => {
      const ry = y + index * rowH;
      const [label, text] = lettered ? entry.split(' · ') : [String(index + 1).padStart(2, '0'), entry];
      ctx.fillStyle = C.border; ctx.fillRect(PAD, ry, maxW, 2);
      ctx.fillStyle = accent; ctx.font = lettered ? `700 40px ${F.head}` : `500 28px ${F.mono}`; ctx.fillText(label, PAD, ry + rowH * 0.67);
      ctx.fillStyle = C.text; ctx.font = `500 40px ${F.body}`; ctx.fillText(text, PAD + 80, ry + rowH * 0.68);
    }));
    y += spec.list.length * rowH + 30;
  }

  if (spec.score) {
    const s = spec.score; const bh = 250;
    enter(0.18, () => {
      roundRect(ctx, PAD, y, maxW, bh, 32); ctx.fillStyle = C.surface; ctx.fill(); ctx.strokeStyle = C.border; ctx.lineWidth = 2; ctx.stroke();
      [[s.a, s.sa, true], [s.b, s.sb, false]].forEach(([name, value, lead], index) => {
        const ry = y + 40 + index * 100;
        if (lead) { ctx.fillStyle = accent; ctx.beginPath(); ctx.arc(PAD + 50, ry + 32, 10, 0, Math.PI * 2); ctx.fill(); }
        ctx.fillStyle = C.text; ctx.font = `600 42px ${F.body}`; ctx.fillText(name, PAD + 80, ry + 46);
        ctx.fillStyle = lead ? accent : C.text; ctx.font = `500 72px ${F.mono}`; ctx.textAlign = 'right'; ctx.fillText(value, PAD + maxW - 40, ry + 56); ctx.textAlign = 'left';
      });
      ctx.fillStyle = C.dim; ctx.font = `400 24px ${F.mono}`; ctx.fillText((s.note ?? 'Illustrative').toUpperCase(), PAD, y + bh + 40);
    });
    y += bh + 70;
  }

  if (spec.bracket) {
    enter(0.18, () => {
      ctx.lineWidth = 4;
      const box = (x, by, label, hi) => { roundRect(ctx, x, by, 250, 74, 18); ctx.fillStyle = hi ? hexA(accent, 0.18) : C.surface; ctx.fill(); ctx.strokeStyle = hi ? accent : C.border; ctx.stroke(); ctx.fillStyle = hi ? accent : C.muted; ctx.font = `500 30px ${F.body}`; ctx.fillText(label, x + 24, by + 47); };
      const cols = [PAD, PAD + 330, PAD + 660];
      ['Team 1', 'Team 4', 'Team 2', 'Team 3'].forEach((label, i) => box(cols[0], y + i * 100, label, i === 0 || i === 3));
      box(cols[1], y + 50, 'Team 1', true); box(cols[1], y + 250, 'Team 3', false); box(cols[2], y + 150, 'Champion', true);
      ctx.strokeStyle = C.border; ctx.beginPath();
      [[0, 50], [1, 50], [2, 250], [3, 250]].forEach(([i, ty]) => { ctx.moveTo(cols[0] + 250, y + i * 100 + 37); ctx.lineTo(cols[1], y + ty + 37); });
      ctx.moveTo(cols[1] + 250, y + 87); ctx.lineTo(cols[2], y + 187); ctx.moveTo(cols[1] + 250, y + 287); ctx.lineTo(cols[2], y + 187); ctx.stroke();
      ctx.fillStyle = C.dim; ctx.font = `400 24px ${F.mono}`; ctx.fillText('ILLUSTRATIVE BRACKET', PAD, y + 430);
    });
    y += 470;
  }

  // CTA pill, kept above the Reels/Stories UI on tall formats.
  if (spec.cta) {
    enter(0.3, () => {
      ctx.font = `600 36px ${F.body}`;
      const tw = ctx.measureText(spec.cta).width; const ph = 86; const py = Math.max(y, tall ? h - 470 : h - PAD - ph);
      roundRect(ctx, PAD, py, tw + 84, ph, ph / 2); ctx.fillStyle = accent; ctx.fill();
      ctx.fillStyle = C.ink; ctx.fillText(spec.cta, PAD + 42, py + 56);
    });
    y = Math.max(y, tall ? h - 470 : h - PAD - 86) + 86;
  }
  return y;
}

function canvasFor(h) {
  const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = h; document.body.append(canvas);
  return canvas;
}

window.renderImage = (spec, { h, sport, tall, quality = 0.92 }) => {
  const canvas = canvasFor(h);
  card(canvas.getContext('2d'), spec, { h, sport, tall });
  const url = canvas.toDataURL('image/jpeg', quality); canvas.remove();
  return url.split(',')[1];
};

/** Original 120 bpm instrumental bed, synthesised in the browser so there are no licensing questions. */
function music(actx, out, duration) {
  const beat = 0.5; const master = actx.createGain(); master.connect(out);
  const start = actx.currentTime + 0.05;
  master.gain.setValueAtTime(0.55, start); master.gain.setValueAtTime(0.55, start + duration - 1); master.gain.linearRampToValueAtTime(0, start + duration);
  const noise = actx.createBuffer(1, actx.sampleRate * 0.1, actx.sampleRate); const data = noise.getChannelData(0);
  for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
  const roots = [110, 87.31, 130.81, 98];
  for (let i = 0; i * beat < duration; i += 1) {
    const t = start + i * beat;
    const kick = actx.createOscillator(); const kg = actx.createGain(); kick.frequency.setValueAtTime(140, t); kick.frequency.exponentialRampToValueAtTime(45, t + 0.25);
    kg.gain.setValueAtTime(0.9, t); kg.gain.exponentialRampToValueAtTime(0.001, t + 0.3); kick.connect(kg).connect(master); kick.start(t); kick.stop(t + 0.32);
    const hat = actx.createBufferSource(); hat.buffer = noise; const hp = actx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 7000;
    const hg = actx.createGain(); hg.gain.setValueAtTime(0.25, t + beat / 2); hg.gain.exponentialRampToValueAtTime(0.001, t + beat / 2 + 0.06);
    hat.connect(hp).connect(hg).connect(master); hat.start(t + beat / 2);
    const root = roots[Math.floor(i / 4) % roots.length];
    for (const [offset, mult] of [[0, 1], [0.25, 2]]) {
      const bass = actx.createOscillator(); bass.type = 'sawtooth'; bass.frequency.value = root * mult;
      const lp = actx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 600;
      const bg = actx.createGain(); bg.gain.setValueAtTime(0.18, t + offset); bg.gain.exponentialRampToValueAtTime(0.001, t + offset + 0.22);
      bass.connect(lp).connect(bg).connect(master); bass.start(t + offset); bass.stop(t + offset + 0.24);
    }
    if (i % 4 === 0) for (const ratio of [2, 2.5, 3]) {
      const pad = actx.createOscillator(); pad.type = 'triangle'; pad.frequency.value = root * ratio;
      const pg = actx.createGain(); pg.gain.setValueAtTime(0, t); pg.gain.linearRampToValueAtTime(0.05, t + 0.4); pg.gain.linearRampToValueAtTime(0, t + beat * 4);
      pad.connect(pg).connect(master); pad.start(t); pad.stop(t + beat * 4);
    }
  }
}

/** Frame for time `elapsed` of a Reel: scene card, progress segments and an accent wipe between scenes. */
function reelFrame(ctx, scenes, { sport, sceneSeconds, h }, elapsed) {
  const accent = ACCENT[sport] ?? ACCENT.multi;
  const index = Math.min(Math.floor(elapsed / sceneSeconds), scenes.length - 1);
  const local = Math.min((elapsed - index * sceneSeconds) / sceneSeconds, 1);
  card(ctx, scenes[index], { h, sport, tall: true, p: local * 2.2, time: elapsed });
  const segW = (W - PAD * 2 - (scenes.length - 1) * 12) / scenes.length;
  scenes.forEach((_, i) => {
    const x = PAD + i * (segW + 12);
    ctx.fillStyle = hexA(C.text, 0.2); ctx.fillRect(x, 150, segW, 6);
    ctx.fillStyle = C.text; ctx.fillRect(x, 150, segW * (i < index ? 1 : i === index ? local : 0), 6);
  });
  const edge = Math.min(local, 1 - local) * sceneSeconds;
  if (edge < 0.18 && !(index === 0 && local < 0.5) && !(index === scenes.length - 1 && local > 0.5)) {
    const k = 1 - edge / 0.18; ctx.fillStyle = accent;
    if (local > 0.5) ctx.fillRect(0, 0, W * k, h); else ctx.fillRect(W * (1 - k), 0, W * k, h);
  }
}

/**
 * Encodes a Reel frame by frame with WebCodecs (H.264 High + AAC-LC, constant 30 fps) and muxes a
 * standard fast-start MP4, the format Instagram's publishing API expects. Needs window.Mp4Muxer.
 */
window.encodeReel = async (scenes, { sport, sceneSeconds = 3, h = 1920, fps = 30 }) => {
  const duration = scenes.length * sceneSeconds;
  const sampleRate = 48000;
  const { Muxer, ArrayBufferTarget } = window.Mp4Muxer;
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: W, height: h, frameRate: fps },
    audio: { codec: 'aac', numberOfChannels: 2, sampleRate },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });
  let failure = null;
  const video = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: e => { failure = e; } });
  video.configure({ codec: 'avc1.640028', width: W, height: h, bitrate: 8_000_000, framerate: fps, avc: { format: 'avc' } });
  const audio = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error: e => { failure = e; } });
  audio.configure({ codec: 'mp4a.40.2', sampleRate, numberOfChannels: 2, bitrate: 128_000 });

  const canvas = canvasFor(h); const ctx = canvas.getContext('2d');
  const frames = Math.round(duration * fps);
  for (let i = 0; i < frames; i += 1) {
    reelFrame(ctx, scenes, { sport, sceneSeconds, h }, i / fps);
    const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
    video.encode(frame, { keyFrame: i % (fps * 2) === 0 });
    frame.close();
    if (video.encodeQueueSize > 10) await new Promise(resolve => setTimeout(resolve, 0));
    if (failure) throw failure;
  }
  await video.flush();
  canvas.remove();

  const offline = new OfflineAudioContext(2, Math.round(duration * sampleRate), sampleRate);
  music(offline, offline.destination, duration);
  const rendered = await offline.startRendering();
  const block = sampleRate; // one-second chunks
  for (let start = 0; start < rendered.length; start += block) {
    const length = Math.min(block, rendered.length - start);
    const data = new Float32Array(length * 2);
    data.set(rendered.getChannelData(0).subarray(start, start + length), 0);
    data.set(rendered.getChannelData(1).subarray(start, start + length), length);
    const chunk = new AudioData({ format: 'f32-planar', sampleRate, numberOfFrames: length, numberOfChannels: 2, timestamp: Math.round((start * 1e6) / sampleRate), data });
    audio.encode(chunk); chunk.close();
  }
  await audio.flush();
  if (failure) throw failure;
  muxer.finalize();
  const bytes = new Uint8Array(muxer.target.buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};
