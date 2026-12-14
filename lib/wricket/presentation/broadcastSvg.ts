import { broadcastPalette as p, type OverSummary } from './broadcast';

/**
 * SVG artwork for the live broadcast graphics. Rendered through expo-image as
 * data URIs (see svg.ts), so only gradients, shapes and opacity are used: no
 * filters, which Android's SVG renderer ignores.
 */

const round = (value: number) => Math.round(value * 100) / 100;

/** Night-match backdrop: floodlight glows, mown stripes, boundary rope and pitch strip. */
export function stadiumBackdropSvg(tint: string = p.accent): string {
  const stripes = Array.from({ length: 10 }, (_, index) => `<rect x="${index * 40}" y="0" width="20" height="240" fill="${tint}" opacity="0.022"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="240" viewBox="0 0 400 240" preserveAspectRatio="none">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${p.pitch}"/><stop offset="1" stop-color="${p.pitchDeep}"/></linearGradient>
<radialGradient id="l1" cx="0.06" cy="-0.15" r="0.75"><stop offset="0" stop-color="${p.floodlight}" stop-opacity="0.24"/><stop offset="0.45" stop-color="${p.floodlight}" stop-opacity="0.06"/><stop offset="1" stop-color="${p.floodlight}" stop-opacity="0"/></radialGradient>
<radialGradient id="l2" cx="0.96" cy="-0.2" r="0.65"><stop offset="0" stop-color="${tint}" stop-opacity="0.2"/><stop offset="1" stop-color="${tint}" stop-opacity="0"/></radialGradient>
<linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop offset="0.55" stop-color="${p.pitchDeep}" stop-opacity="0"/><stop offset="1" stop-color="${p.pitchDeep}" stop-opacity="0.85"/></linearGradient>
</defs>
<rect width="400" height="240" fill="url(#bg)"/>${stripes}
<ellipse cx="200" cy="262" rx="270" ry="160" fill="none" stroke="${tint}" stroke-opacity="0.16" stroke-width="1.2" stroke-dasharray="2 7"/>
<ellipse cx="200" cy="262" rx="150" ry="92" fill="none" stroke="${tint}" stroke-opacity="0.08"/>
<rect x="187" y="168" width="26" height="90" rx="3" fill="#d9c58c" opacity="0.07"/>
<rect width="400" height="240" fill="url(#l1)"/><rect width="400" height="240" fill="url(#l2)"/><rect width="400" height="240" fill="url(#fade)"/>
</svg>`;
}

/** Progress ring with a gradient arc, a soft under-glow, tick marks and a bright tip. */
export function progressRingSvg(fraction: number, from: string = p.four, to: string = p.accent): string {
  const r = 48; const c = 2 * Math.PI * r; const f = Math.max(0, Math.min(1, fraction));
  const ticks = Array.from({ length: 40 }, (_, index) => {
    const a = (index / 40) * 2 * Math.PI - Math.PI / 2;
    const r1 = index % 5 === 0 ? 55 : 56.5; const r2 = 58.5;
    return `<line x1="${round(60 + r1 * Math.cos(a))}" y1="${round(60 + r1 * Math.sin(a))}" x2="${round(60 + r2 * Math.cos(a))}" y2="${round(60 + r2 * Math.sin(a))}" stroke="#ffffff" stroke-opacity="${index % 5 === 0 ? 0.28 : 0.12}" stroke-width="1"/>`;
  }).join('');
  const tipAngle = f * 2 * Math.PI - Math.PI / 2;
  const arc = f > 0 ? `<circle cx="60" cy="60" r="${r}" fill="none" stroke="url(#arc)" stroke-opacity="0.2" stroke-width="15" stroke-linecap="round" stroke-dasharray="${round(c * f)} ${round(c)}" transform="rotate(-90 60 60)"/>
<circle cx="60" cy="60" r="${r}" fill="none" stroke="url(#arc)" stroke-width="7" stroke-linecap="round" stroke-dasharray="${round(c * f)} ${round(c)}" transform="rotate(-90 60 60)"/>
<circle cx="${round(60 + r * Math.cos(tipAngle))}" cy="${round(60 + r * Math.sin(tipAngle))}" r="5.5" fill="${to}" fill-opacity="0.3"/>
<circle cx="${round(60 + r * Math.cos(tipAngle))}" cy="${round(60 + r * Math.sin(tipAngle))}" r="2.6" fill="#ffffff"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">
<defs><linearGradient id="arc" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient>
<radialGradient id="core"><stop offset="0" stop-color="${to}" stop-opacity="0.12"/><stop offset="1" stop-color="${to}" stop-opacity="0"/></radialGradient></defs>
<circle cx="60" cy="60" r="44" fill="url(#core)"/>${ticks}
<circle cx="60" cy="60" r="${r}" fill="none" stroke="#ffffff" stroke-opacity="0.07" stroke-width="7"/>${arc}
</svg>`;
}

/** Runs-per-over bars; wickets as red beads above each bar, boundary-heavy overs capped in gold. */
export function manhattanSvg(overs: readonly OverSummary[], oversLimit: number): string {
  const width = 320; const height = 128; const base = 112; const top = 18;
  const count = Math.max(overs.length, Math.min(Math.max(oversLimit, 1), 50), 6);
  const slot = (width - 8) / count; const barWidth = Math.max(3, Math.min(16, slot - 3));
  const max = Math.max(12, ...overs.map(over => over.runs));
  const average = overs.length ? overs.reduce((sum, over) => sum + over.runs, 0) / overs.length : 0;
  const bars = overs.map((over, index) => {
    const x = round(4 + index * slot + (slot - barWidth) / 2);
    const h = round(Math.max(2, (over.runs / max) * (base - top)));
    const y = round(base - h);
    const latest = index === overs.length - 1;
    const cap = over.boundaries >= 2 ? `<rect x="${x}" y="${y}" width="${round(barWidth)}" height="3" rx="1.5" fill="${p.six}"/>` : '';
    const beads = Array.from({ length: over.wickets }, (_, w) => `<circle cx="${round(x + barWidth / 2)}" cy="${round(y - 6 - w * 7)}" r="2.8" fill="${p.wicket}"/>`).join('');
    return `<rect x="${x}" y="${y}" width="${round(barWidth)}" height="${h}" rx="${round(Math.min(3, barWidth / 2))}" fill="url(#bar)" opacity="${latest ? 1 : 0.72}"/>${cap}${beads}`;
  }).join('');
  const avgY = round(base - (average / max) * (base - top));
  const avg = overs.length ? `<line x1="4" y1="${avgY}" x2="${width - 4}" y2="${avgY}" stroke="#ffffff" stroke-opacity="0.25" stroke-dasharray="3 4"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
<defs><linearGradient id="bar" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${p.accent}" stop-opacity="0.35"/><stop offset="1" stop-color="${p.four}"/></linearGradient></defs>
<line x1="4" y1="${base}" x2="${width - 4}" y2="${base}" stroke="#ffffff" stroke-opacity="0.14"/>${avg}${bars}
</svg>`;
}

/** Red → gold → green track for the momentum meter. */
export function momentumTrackSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="10" viewBox="0 0 300 10" preserveAspectRatio="none">
<defs><linearGradient id="m" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${p.wicket}"/><stop offset="0.5" stop-color="${p.six}"/><stop offset="1" stop-color="${p.accent}"/></linearGradient></defs>
<rect width="300" height="10" rx="5" fill="url(#m)" opacity="0.85"/><rect x="149" y="0" width="2" height="10" fill="#000000" opacity="0.35"/>
</svg>`;
}
