import { afterEach, describe, expect, it, vi } from 'vitest';

import { isReleasedPath, isSportReleased, releasedSportCodes } from './sportRelease';

afterEach(() => { vi.unstubAllEnvs(); });

describe('sport release gate', () => {
  it('always keeps Cricket released', () => {
    expect(isSportReleased('CRICKET', false)).toBe(true);
  });

  it('still supports an explicit emergency disable switch', () => {
    for (const code of ['BADMINTON', 'TENNIS', 'PADEL', 'TABLE_TENNIS', 'PICKLEBALL']) {
      expect(isSportReleased(code, false)).toBe(false);
    }
    expect(releasedSportCodes(['CRICKET', 'TENNIS', 'PADEL'], false)).toEqual(['CRICKET']);
  });

  it.each([undefined, '', 'false', 'TRUE', '1'])('hides every other sport when the flag is %s', async value => {
    vi.resetModules();
    vi.stubEnv('EXPO_PUBLIC_ENABLE_NON_CRICKET_SPORTS', value);
    const release = await import('./sportRelease');
    expect(release.releasedSportCodes(['CRICKET', 'TENNIS', 'PADEL'])).toEqual(['CRICKET']);
  });

  it('treats only a hidden sport’s own routes as unreleased', () => {
    for (const path of ['/tennis', '/badminton/match/1/watch', '/table-tennis?x=1']) {
      expect(isReleasedPath(path, false)).toBe(false);
      expect(isReleasedPath(path, true)).toBe(true);
    }
    for (const path of ['/wricket/live', '/live', '/', '/constructor', '/tournament?id=tennis']) {
      expect(isReleasedPath(path, false)).toBe(true);
    }
  });

  it('releases the resident implementations when explicitly enabled', () => {
    expect(isSportReleased('TENNIS')).toBe(true);
    expect(releasedSportCodes(['CRICKET', 'TENNIS', 'PADEL'])).toEqual([
      'CRICKET',
      'TENNIS',
      'PADEL',
    ]);
    expect(releasedSportCodes(['CRICKET', 'TENNIS', 'PADEL'], true)).toEqual([
      'CRICKET',
      'TENNIS',
      'PADEL',
    ]);
  });
});
