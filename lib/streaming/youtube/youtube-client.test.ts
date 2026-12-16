import { describe, expect, it } from 'vitest';

import { burnInLabels, burnInStrings, SIDE_FALLBACK_LABELS, type BurnInInput } from '@/components/streaming/burnIn/burnInLabels';
import type { ScoreBugSnapshot } from '@/components/streaming/streamViewModel';
import {
  buildCreateRequest, DEFAULT_YOUTUBE_CHOICE, requestedProvider, youtubeDestination, youtubeOffered, youtubeSetupMissing,
} from '@/components/streaming/publisher/youtubeGoLive';
import {
  isTransientYouTubeError, youtubeErrorKind, youtubeHold, youtubeSpoilerDelayMs, youtubeViewState,
} from '@/components/streaming/youtubeEmbed';
import {
  YOUTUBE_SPOILER_DELAY_MS, type MatchStream, type RacquetScoreSnapshot, type StreamVisibility, type YouTubeConnection, type YouTubeLatency,
} from '@/lib/streaming/contract';

/**
 * Client-side YouTube and burn-in checks (streaming-tester), across the
 * pure modules the screens use: player choice and error mapping, spoiler
 * delay per latency, score bar hidden when the score is burned in, Go live
 * availability, and a property-style fuzz that no player name is ever drawn
 * into the video (BURNED_IN_SCORE_NAMES = TEAMS_ONLY).
 */

/** Deterministic PRNG (mulberry32), so failures reproduce. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = ['Ann', 'Bea', 'Chen', 'Dev', 'Eko', 'Femi', 'Gita', 'Hugo', 'Ines', 'Jun', 'Kofi', 'Lena', 'María', 'Nikolai', 'Oyelaran', 'Priya', 'Zoë'];
const LAST = ['Lee', 'Kim', 'Okafor', 'Ramírez', 'Nguyen', 'Van der Berg', "O'Neill", 'Smith-Jones', 'Bhattacharya', 'Ito', 'Lindqvist'];
const TEAMS = ['Riverside Shuttlers', 'Club Azul', 'North Stars', 'Phoenix BC', 'Harbour Racquets', 'Alpha XI', 'Beta CC'];
const PAIR_SEPARATORS = [' / ', '/', ' & ', ' + ', ' and '];

const words = (text: string) => text.toLowerCase().normalize('NFC').replace(/\s+/g, ' ').trim();

function personName(next: () => number) {
  const pick = <T,>(list: readonly T[]) => list[Math.floor(next() * list.length)];
  return `${pick(FIRST)} ${pick(LAST)}`;
}

/** Every individual player in a side name such as "Ann Lee / Bea Kim". */
function playersIn(sideName: string): string[] {
  return sideName.split(/\s*(?:\/|&|\+| and )\s*/i).map(words).filter(Boolean);
}

function racquetSnapshot(next: () => number, sides: [string, string], extras: Partial<RacquetScoreSnapshot> = {}): RacquetScoreSnapshot {
  const status = (['LIVE', 'LIVE', 'LIVE', 'COMPLETED'] as const)[Math.floor(next() * 4)];
  const side = (name: string, serving: boolean) => ({ name, unitsWon: Math.floor(next() * 3), currentScore: String(Math.floor(next() * 22)), serving });
  return {
    kind: 'RACQUET', key: `k${next()}`, sport: 'BADMINTON', detail: 'FULL', status, sides: [side(sides[0], true), side(sides[1], false)], rounds: [],
    currentUnitLabel: status === 'LIVE' ? `GAME ${1 + Math.floor(next() * 3)}` : undefined,
    context: status === 'LIVE' && next() < 0.3 ? 'MATCH POINT' : undefined,
    winnerName: status === 'COMPLETED' ? sides[Math.floor(next() * 2)] : undefined,
    ...extras,
  };
}

function cricketSnapshot(next: () => number, batting: string, bowling: string, players: string[]): ScoreBugSnapshot {
  return {
    key: `c${next()}`, batting, bowling, runs: Math.floor(next() * 300), wickets: Math.floor(next() * 10), overs: `${Math.floor(next() * 20)}.${Math.floor(next() * 6)}`,
    balls: [],
    batters: players.slice(0, 2).map((name, i) => ({ id: `b${i}`, name, runs: 10, balls: 12, striker: i === 0 })) as unknown as ScoreBugSnapshot['batters'],
    bowler: { id: 'w', name: players[2], overs: '3.0', runs: 20, wickets: 1 } as unknown as ScoreBugSnapshot['bowler'],
    target: next() < 0.5 ? Math.floor(next() * 300) : undefined,
  };
}

function expectNoPlayer(labels: ReturnType<typeof burnInLabels>, players: string[], context: string) {
  if (!labels) return;
  const drawn = words(burnInStrings(labels).join(' | '));
  for (const player of players) expect(drawn.includes(player), `${context}: "${player}" drawn in "${drawn}"`).toBe(false);
}

describe('burnInLabels never draws a player name (fuzz)', () => {
  it('cricket: only team names, scores, overs and target, whatever the batters and bowler are called', () => {
    const next = rng(1);
    for (let i = 0; i < 500; i += 1) {
      const players = [personName(next), personName(next), personName(next)];
      const labels = burnInLabels({ kind: 'CRICKET', snapshot: cricketSnapshot(next, TEAMS[i % TEAMS.length], TEAMS[(i + 1) % TEAMS.length], players) });
      expectNoPlayer(labels, players.map(words), `cricket #${i}`);
    }
  });

  it('racquet singles and doubles, finished (winner) or live, with or without team names', () => {
    const next = rng(2);
    for (let i = 0; i < 2000; i += 1) {
      const doubles = next() < 0.5;
      const side = () => (doubles ? `${personName(next)}${PAIR_SEPARATORS[Math.floor(next() * PAIR_SEPARATORS.length)]}${personName(next)}` : personName(next));
      const sides: [string, string] = [side(), side()];
      const players = sides.flatMap(playersIn);
      const snapshot = racquetSnapshot(next, sides);
      // Team names: none, real clubs, or (wrongly) a player, a partner or a pair.
      const candidates = [undefined, TEAMS[i % TEAMS.length], sides[0], playersIn(sides[1]).at(-1), sides[1].toUpperCase(), `  ${sides[0]}  `];
      const teamNames: [string | undefined, string | undefined] = [candidates[Math.floor(next() * candidates.length)], candidates[Math.floor(next() * candidates.length)]];
      const input: BurnInInput = { kind: 'RACQUET', snapshot, teamNames };
      expectNoPlayer(burnInLabels(input), players, `racquet #${i} ${JSON.stringify({ sides, teamNames })}`);
    }
  });

  it('a context or unit label that names a player is dropped', () => {
    const next = rng(3);
    for (let i = 0; i < 300; i += 1) {
      const sides: [string, string] = [personName(next), `${personName(next)} / ${personName(next)}`];
      const snapshot = racquetSnapshot(next, sides, { status: 'LIVE', context: `${playersIn(sides[1])[1].toUpperCase()} TO SERVE`, currentUnitLabel: `${sides[0]} GAME` });
      expectNoPlayer(burnInLabels({ kind: 'RACQUET', snapshot }), sides.flatMap(playersIn), `tags #${i}`);
    }
  });

  it('real team names are kept, player names fall back to Side A / Side B', () => {
    const snapshot = racquetSnapshot(rng(4), ['Ann Lee', 'Bea Kim / Chen Ito'], { status: 'LIVE' });
    const labels = burnInLabels({ kind: 'RACQUET', snapshot, teamNames: ['Club Azul', 'Chen Ito'] });
    expect(labels?.kind === 'RACQUET' && labels.sides.map(s => s.label)).toEqual(['Club Azul', SIDE_FALLBACK_LABELS[1]]);
  });

  // DEFECT (low, latent): mentionsParticipant compares lower-cased text without
  // collapsing whitespace, but tidy() collapses it before drawing. A "team
  // name" that is a player's name with a double space or a no-break space
  // passes the check and is drawn as the plain name.
  // components/streaming/burnIn/burnInLabels.ts:66-77 (lower/mentionsParticipant).
  // GoLiveScreen passes no teamNames today, so nothing leaks in the app yet.
  it('treats whitespace variants of a player name as that player', () => {
    const snapshot = racquetSnapshot(rng(5), ['Ann Lee', 'Bea Kim'], { status: 'LIVE' });
    for (const variant of ['Ann  Lee', 'Ann Lee', 'Ann\tLee']) {
      expectNoPlayer(burnInLabels({ kind: 'RACQUET', snapshot, teamNames: [variant, undefined] }), ['ann lee'], variant);
    }
  });
});

const YT = (overrides: Partial<NonNullable<MatchStream['youtube']>> = {}): NonNullable<MatchStream['youtube']> => ({
  videoId: 'abcdefghijk', channelKind: 'SPORTSTAGE', channelTitle: 'SportStage', embeddable: true, watchUrl: 'https://www.youtube.com/watch?v=abcdefghijk', latency: 'low', ...overrides,
});
type ViewStream = Pick<MatchStream, 'status' | 'youtube' | 'burnedInScore'>;
const stream = (overrides: Partial<ViewStream> = {}): ViewStream => ({ status: 'LIVE', youtube: YT(), ...overrides });

describe('YouTube player choice, errors and spoiler delay', () => {
  it('uses the fixed delay for each latency mode, low when unknown', () => {
    for (const latency of ['normal', 'low', 'ultraLow'] as YouTubeLatency[]) expect(youtubeSpoilerDelayMs(latency)).toBe(YOUTUBE_SPOILER_DELAY_MS[latency]);
    expect(youtubeSpoilerDelayMs(undefined)).toBe(YOUTUBE_SPOILER_DELAY_MS.low);
    expect(YOUTUBE_SPOILER_DELAY_MS.ultraLow).toBeLessThan(YOUTUBE_SPOILER_DELAY_MS.low);
    expect(YOUTUBE_SPOILER_DELAY_MS.low).toBeLessThan(YOUTUBE_SPOILER_DELAY_MS.normal);
  });

  it('maps every IFrame error code; 101/150/153 link out without Retry', () => {
    expect([2, 5, 100, 101, 150, 153, 999].map(youtubeErrorKind)).toEqual(['invalidParameter', 'html5', 'notFound', 'embedNotAllowed', 'embedNotAllowed', 'identity', 'unknown']);
    for (const code of [101, 150, 153]) {
      const view = youtubeViewState(stream(), { playerError: youtubeErrorKind(code) });
      expect(view).toMatchObject({ kind: 'linkOut', retry: false, watchUrl: 'https://www.youtube.com/watch?v=abcdefghijk' });
    }
    expect(isTransientYouTubeError('loadFailed')).toBe(true);
  });

  it('matrix: status × embeddable × burnedInScore × error → view, score bar and hold', () => {
    const statuses: MatchStream['status'][] = ['CREATED', 'LIVE', 'RECONNECTING', 'ENDED', 'FAILED'];
    for (const status of statuses) for (const embeddable of [true, false]) for (const burnedInScore of [false, true]) for (const playerError of [undefined, 'html5', 'embedNotAllowed'] as const) {
      const view = youtubeViewState(stream({ status, burnedInScore, youtube: YT({ embeddable }) }), { playerError });
      const live = status === 'LIVE' || status === 'RECONNECTING';
      const label = JSON.stringify({ status, embeddable, burnedInScore, playerError });
      // Score bar: live only, never when the score is in the video.
      expect(view.showScoreBar, label).toBe(live && !burnedInScore);
      if (status === 'CREATED') expect(view.kind, label).toBe('starting');
      else if (status === 'FAILED') expect(view.kind, label).toBe('unavailable');
      else expect(view.kind, label).toBe(!embeddable || playerError ? 'linkOut' : 'embed');
      // Never a Retry for a permanent problem.
      if (view.retry) expect(playerError, label).toBe('html5');
      // Hold: an embedded live player holds until playing; a link-out card never holds while live.
      if (live) {
        expect(youtubeHold(view, false), label).toBe(view.kind !== 'linkOut');
        expect(youtubeHold(view, true), label).toBe(view.kind !== 'embed' && view.kind !== 'linkOut');
      } else {
        expect(youtubeHold(view, true), label).toBe(true);
      }
    }
  });

  it('an unsafe video id never reaches the embed and links out via a rebuilt URL', () => {
    const view = youtubeViewState(stream({ youtube: YT({ videoId: 'abc"><script>', watchUrl: 'javascript:alert(1)' }) }));
    expect(view.kind).toBe('linkOut');
    expect(view.watchUrl).toMatch(/^https:\/\/www\.youtube\.com\/watch\?v=/);
    expect(view.videoId).toBeUndefined();
  });
});

describe('Go live availability (server switch, fallback, block)', () => {
  const conn = (overrides: Partial<YouTubeConnection>): YouTubeConnection => ({ status: 'NOT_CONNECTED', ...overrides } as YouTubeConnection);
  const visibilities: StreamVisibility[] = ['PUBLIC', 'TOURNAMENT', 'FOLLOWERS'];

  it('never asks for YouTube when the service is off, unknown or blocked, or the audience is not public', () => {
    const cases: (YouTubeConnection | undefined)[] = [
      undefined,
      conn({ serviceAvailable: false, fallbackAvailable: true }),
      conn({ status: 'CONNECTED', channelId: 'UC1', liveReady: true, embedReady: true, liveBlocked: false, serviceAvailable: false }),
      conn({ status: 'CONNECTED', channelId: 'UC1', liveReady: false, embedReady: false, liveBlocked: true, serviceAvailable: true, fallbackAvailable: true }),
    ];
    for (const connection of cases) for (const visibility of visibilities) {
      const destination = youtubeDestination(connection);
      for (const enabled of [undefined, true]) {
        expect(requestedProvider(visibility, { ...DEFAULT_YOUTUBE_CHOICE, enabled }, destination), JSON.stringify({ connection, visibility, enabled })).toBe('CLOUDFLARE');
      }
    }
    for (const visibility of ['TOURNAMENT', 'FOLLOWERS'] as StreamVisibility[]) {
      const ready = youtubeDestination(conn({ status: 'CONNECTED', channelId: 'UC1', liveReady: true, embedReady: true, liveBlocked: false, serviceAvailable: true }));
      expect(youtubeOffered(visibility, ready)).toBe(false);
    }
  });

  it('the YouTube request always carries the made-for-kids answer; Cloudflare requests stay as before', () => {
    expect(youtubeSetupMissing('YOUTUBE', DEFAULT_YOUTUBE_CHOICE)).toBeTruthy();
    expect(buildCreateRequest({ matchId: 'm', sport: 'CRICKET', visibility: 'PUBLIC', provider: 'CLOUDFLARE', choice: DEFAULT_YOUTUBE_CHOICE })).toEqual({ matchId: 'm', visibility: 'PUBLIC' });
    expect(buildCreateRequest({ matchId: 'm', sport: 'CRICKET', visibility: 'TOURNAMENT', provider: 'CLOUDFLARE', choice: DEFAULT_YOUTUBE_CHOICE, burnedInScore: false })).toEqual({ matchId: 'm', visibility: 'TOURNAMENT' });
    const yt = buildCreateRequest({ matchId: 'm', sport: 'BADMINTON', visibility: 'PUBLIC', provider: 'YOUTUBE', choice: { ...DEFAULT_YOUTUBE_CHOICE, madeForKids: false, consent: true } });
    expect(yt).toMatchObject({ provider: 'YOUTUBE', madeForKids: false, latency: 'low', sport: 'BADMINTON' });
  });
});
