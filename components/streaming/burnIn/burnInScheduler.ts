import type { BurnInLabels } from './burnInLabels';

/**
 * Placement of the burned-in bar, designed on the 1280×720 reference frame.
 * Every encoder profile is 16:9, so the percentages keep the same shape at
 * 854×480 and 640×360 (Android scales the 1280-based PNG on the GPU).
 */
export const REFERENCE_FRAME = { width: 1280, height: 720 } as const;

export interface BurnInGeometry {
  /** Captured PNG size in pixels. */
  pixelWidth: number;
  pixelHeight: number;
  /** Placement in % of the output frame, origin top-left. */
  x: number;
  y: number;
  width: number;
  height: number;
}

function place(pixelWidth: number, pixelHeight: number, left: number, top: number): BurnInGeometry {
  const pct = (value: number, of: number) => Math.round((value / of) * 100 * 1000) / 1000;
  return {
    pixelWidth,
    pixelHeight,
    x: pct(left, REFERENCE_FRAME.width),
    y: pct(top, REFERENCE_FRAME.height),
    width: pct(pixelWidth, REFERENCE_FRAME.width),
    height: pct(pixelHeight, REFERENCE_FRAME.height),
  };
}

/** Cricket: a wide single-row bar along the bottom (title-safe margins). */
export const CRICKET_GEOMETRY = place(1152, 64, 64, 720 - 64 - 40);
/** Racquet: a compact two-row box in the top-left corner. */
export const RACQUET_GEOMETRY = place(440, 120, 40, 32);

export function burnInGeometry(kind: BurnInLabels['kind']): BurnInGeometry {
  return kind === 'CRICKET' ? CRICKET_GEOMETRY : RACQUET_GEOMETRY;
}

export interface OverlayTarget {
  setOverlay(overlay: { path: string; x: number; y: number; width: number; height: number }): void;
  clearOverlay(): void;
}

export interface BurnInSchedulerDeps {
  /** Capture the hidden bar (already rendered for `labels`) to a local PNG path. */
  capture(labels: BurnInLabels, geometry: BurnInGeometry): Promise<string>;
  target(): OverlayTarget | null;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  debounceMs?: number;
}

export const BURN_IN_DEBOUNCE_MS = 300;

/**
 * Coalesces score changes into overlay updates: waits `debounceMs` after the
 * last change, skips a key that is already on air, runs at most one capture at
 * a time and the latest labels always win. `update(undefined)` clears.
 */
export function createBurnInScheduler(deps: BurnInSchedulerDeps) {
  const debounceMs = deps.debounceMs ?? BURN_IN_DEBOUNCE_MS;
  let latest: BurnInLabels | undefined;
  let sentKey: string | undefined;
  let timer: unknown;
  let inFlight = false;
  let rerun = false;
  let disposed = false;

  const clear = () => {
    if (sentKey === undefined) return;
    sentKey = undefined;
    try { deps.target()?.clearOverlay(); } catch { /* overlay is best effort */ }
  };

  const flush = async (): Promise<void> => {
    timer = undefined;
    if (disposed) return;
    if (inFlight) { rerun = true; return; }
    const labels = latest;
    if (!labels) { clear(); return; }
    if (labels.key === sentKey) return;
    inFlight = true;
    try {
      const geometry = burnInGeometry(labels.kind);
      const path = await deps.capture(labels, geometry);
      // Dropped if cleared, disposed or superseded meanwhile (the newer one follows).
      if (!disposed && latest?.key === labels.key) {
        const target = deps.target();
        if (target) {
          target.setOverlay({ path, x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height });
          sentKey = labels.key;
        }
      }
    } catch {
      // Best effort: the next score change retries.
    } finally {
      inFlight = false;
    }
    if (rerun || (latest && latest.key !== sentKey) || (!latest && sentKey !== undefined)) {
      rerun = false;
      schedule();
    }
  };

  const schedule = () => {
    if (disposed) return;
    if (timer !== undefined) deps.clearTimer(timer);
    timer = deps.setTimer(() => { void flush(); }, debounceMs);
  };

  return {
    update(labels: BurnInLabels | undefined) {
      if (disposed) return;
      latest = labels;
      if (labels?.key === sentKey && !inFlight) {
        if (timer !== undefined) { deps.clearTimer(timer); timer = undefined; }
        return;
      }
      schedule();
    },
    /** Forget what is on air so the next update re-sends (e.g. a new publisher view). */
    reset() { sentKey = undefined; },
    dispose() {
      if (timer !== undefined) deps.clearTimer(timer);
      timer = undefined;
      clear();
      disposed = true;
    },
  };
}

export type BurnInScheduler = ReturnType<typeof createBurnInScheduler>;
