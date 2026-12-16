import { describe, expect, it } from 'vitest';

import { BURN_IN_DEFAULT_ON, BURN_IN_DETAIL, burnInActive, burnInOffered } from './burnInSetting';

describe('burn-in setting', () => {
  it('is offered on Android unless the publisher reports no support', () => {
    expect(burnInOffered('android', undefined)).toBe(true);
    expect(burnInOffered('android', true)).toBe(true);
    expect(burnInOffered('android', false)).toBe(false);
  });

  it('is never offered or active on iOS or web for now', () => {
    for (const os of ['ios', 'web']) {
      expect(burnInOffered(os, true)).toBe(false);
      expect(burnInActive(os, true, true)).toBe(false);
    }
  });

  it('is active only with confirmed support and the toggle on (default on)', () => {
    expect(BURN_IN_DEFAULT_ON).toBe(true);
    expect(burnInActive('android', true, BURN_IN_DEFAULT_ON)).toBe(true);
    expect(burnInActive('android', true, false)).toBe(false);
    expect(burnInActive('android', undefined, true)).toBe(false);
    expect(burnInActive('android', false, true)).toBe(false);
  });

  it('tells the streamer no player names are drawn', () => {
    expect(BURN_IN_DETAIL).toMatch(/never player names/);
  });
});
