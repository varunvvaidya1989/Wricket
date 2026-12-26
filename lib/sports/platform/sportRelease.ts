/**
 * Build-time switch for every sport other than cricket. Off unless exactly
 * 'true', so a build that forgets to set it ships cricket only.
 */
export const NON_CRICKET_SPORTS_ENABLED =
  process.env.EXPO_PUBLIC_ENABLE_NON_CRICKET_SPORTS === 'true';

const SPORT_BY_ROUTE_SEGMENT: Readonly<Record<string, string>> = Object.freeze({
  wricket: 'CRICKET',
  tennis: 'TENNIS',
  badminton: 'BADMINTON',
  padel: 'PADEL',
  'table-tennis': 'TABLE_TENNIS',
  pickleball: 'PICKLEBALL',
});

/** The sport that owns a route's first segment; undefined for shared SportStage routes. */
export function routeSportCode(segment: string | undefined): string | undefined {
  return segment && Object.hasOwn(SPORT_BY_ROUTE_SEGMENT, segment) ? SPORT_BY_ROUTE_SEGMENT[segment] : undefined;
}

export function isSportReleased(
  sportCode: string,
  nonCricketEnabled = NON_CRICKET_SPORTS_ENABLED,
): boolean {
  return sportCode.trim().toUpperCase() === 'CRICKET' || nonCricketEnabled;
}

export function releasedSportCodes(
  sportCodes: readonly string[],
  nonCricketEnabled = NON_CRICKET_SPORTS_ENABLED,
): string[] {
  return sportCodes.filter((code) => isSportReleased(code, nonCricketEnabled));
}

/** False only for in-app paths that belong to a hidden sport. */
export function isReleasedPath(
  path: string,
  nonCricketEnabled = NON_CRICKET_SPORTS_ENABLED,
): boolean {
  const sport = routeSportCode(path.split(/[/?#]/)[1]);
  return !sport || isSportReleased(sport, nonCricketEnabled);
}
