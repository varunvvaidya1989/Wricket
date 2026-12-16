import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BurnInLabels } from './burnInLabels';
import { BURN_IN_DEBOUNCE_MS, CRICKET_GEOMETRY, RACQUET_GEOMETRY, REFERENCE_FRAME, createBurnInScheduler } from './burnInScheduler';

const labels = (key: string): BurnInLabels => ({ kind: 'CRICKET', key, batting: 'A', bowling: 'B', score: '1/0', overs: '0.1 ov' });

function setup(capture = vi.fn(async (l: BurnInLabels) => `/cache/${l.key}.png`)) {
  const target = { setOverlay: vi.fn(), clearOverlay: vi.fn() };
  const scheduler = createBurnInScheduler({
    capture,
    target: () => target,
    setTimer: (cb, ms) => setTimeout(cb, ms),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
  return { target, scheduler, capture };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('burn-in geometry', () => {
  it('fits inside the reference frame and keeps the PNG aspect', () => {
    for (const g of [CRICKET_GEOMETRY, RACQUET_GEOMETRY]) {
      expect(g.x + g.width).toBeLessThanOrEqual(100);
      expect(g.y + g.height).toBeLessThanOrEqual(100);
      const frameAspect = (g.width * REFERENCE_FRAME.width) / (g.height * REFERENCE_FRAME.height);
      expect(frameAspect).toBeCloseTo(g.pixelWidth / g.pixelHeight, 2);
    }
  });
});

describe('createBurnInScheduler', () => {
  it('debounces changes and sends only the latest', async () => {
    const { target, scheduler, capture } = setup();
    scheduler.update(labels('1'));
    scheduler.update(labels('2'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS - 1);
    expect(capture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(target.setOverlay).toHaveBeenCalledWith({ path: '/cache/2.png', x: CRICKET_GEOMETRY.x, y: CRICKET_GEOMETRY.y, width: CRICKET_GEOMETRY.width, height: CRICKET_GEOMETRY.height });
  });

  it('skips an unchanged key', async () => {
    const { target, scheduler, capture } = setup();
    scheduler.update(labels('1'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    scheduler.update(labels('1'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS * 2);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(target.setOverlay).toHaveBeenCalledTimes(1);
  });

  it('runs one capture at a time and follows up with the newest labels', async () => {
    let release: (() => void) | undefined;
    const capture = vi.fn((l: BurnInLabels) => new Promise<string>(resolve => { release = () => resolve(`/cache/${l.key}.png`); }));
    const { target, scheduler } = setup(capture);
    scheduler.update(labels('1'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    scheduler.update(labels('2'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    expect(capture).toHaveBeenCalledTimes(1);
    release!();
    await vi.advanceTimersByTimeAsync(0);
    // '1' was superseded while capturing: not sent.
    expect(target.setOverlay).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    expect(capture).toHaveBeenCalledTimes(2);
    release!();
    await vi.advanceTimersByTimeAsync(0);
    expect(target.setOverlay).toHaveBeenCalledTimes(1);
    expect(target.setOverlay.mock.calls[0][0].path).toBe('/cache/2.png');
  });

  it('clears when there is nothing to draw and on dispose', async () => {
    const { target, scheduler } = setup();
    scheduler.update(labels('1'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    scheduler.update(undefined);
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    expect(target.clearOverlay).toHaveBeenCalledTimes(1);
    scheduler.update(labels('2'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    scheduler.dispose();
    expect(target.clearOverlay).toHaveBeenCalledTimes(2);
    scheduler.update(labels('3'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    expect(target.setOverlay).toHaveBeenCalledTimes(2);
  });

  it('retries on the next change after a failed capture', async () => {
    const capture = vi.fn().mockRejectedValueOnce(new Error('blank')).mockImplementation(async (l: BurnInLabels) => `/cache/${l.key}.png`);
    const { target, scheduler } = setup(capture);
    scheduler.update(labels('1'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    expect(target.setOverlay).not.toHaveBeenCalled();
    scheduler.update(labels('2'));
    await vi.advanceTimersByTimeAsync(BURN_IN_DEBOUNCE_MS);
    expect(target.setOverlay).toHaveBeenCalledTimes(1);
  });
});
