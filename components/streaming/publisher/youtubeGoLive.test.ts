import { describe, expect, it } from 'vitest';

import { sportVisibilityOptions, visibilityOptions } from './publisherLogic';
import {
  DEFAULT_YOUTUBE_CHOICE,
  YOUTUBE_PUBLIC_CONSENT,
  buildCreateRequest,
  createdProvider,
  membersOnlyVisibility,
  requestedProvider,
  youtubeDestination,
  youtubeLiveNotice,
  youtubeOffered,
  youtubeEnabled,
  youtubeSetupMissing,
  type YouTubeChoice,
} from './youtubeGoLive';

const service = { serviceAvailable: true, fallbackAvailable: true };
const ready = { status: 'CONNECTED' as const, channelTitle: 'Club TV', liveReady: true, embedReady: true, liveBlocked: false, ...service };
const notConnected = { status: 'NOT_CONNECTED' as const, ...service };
const answered: YouTubeChoice = { ...DEFAULT_YOUTUBE_CHOICE, madeForKids: false, consent: true };

describe('youtubeDestination', () => {
  it('names the streamer\'s channel when it is ready', () => {
    expect(youtubeDestination(ready)).toMatchObject({ kind: 'ORGANISER', title: 'Your channel: Club TV' });
  });

  it('uses the SportStage channel otherwise', () => {
    for (const connection of [notConnected, { ...ready, embedReady: false }, { ...ready, liveReady: false }, { ...ready, status: 'NEEDS_RECONNECT' as const }]) {
      expect(youtubeDestination(connection)).toMatchObject({ kind: 'SPORTSTAGE', title: 'SportStage YouTube channel' });
    }
  });

  it('refuses YouTube entirely when the channel is blocked and offers members only', () => {
    const destination = youtubeDestination({ ...ready, liveBlocked: true });
    expect(destination.kind).toBe('BLOCKED');
    expect(destination.detail).toMatch(/members only/);
    expect(youtubeOffered('PUBLIC', destination)).toBe(false);
    expect(requestedProvider('PUBLIC', DEFAULT_YOUTUBE_CHOICE, destination)).toBe('CLOUDFLARE');
  });
});

describe('provider choice', () => {
  const sportstage = youtubeDestination(notConnected);

  it('defaults to YouTube for public audiences only', () => {
    expect(DEFAULT_YOUTUBE_CHOICE.enabled).toBeUndefined();
    expect(youtubeEnabled(DEFAULT_YOUTUBE_CHOICE, sportstage)).toBe(true);
    expect(DEFAULT_YOUTUBE_CHOICE.latency).toBe('low');
    expect(requestedProvider('PUBLIC', DEFAULT_YOUTUBE_CHOICE, sportstage)).toBe('YOUTUBE');
    expect(requestedProvider('TOURNAMENT', DEFAULT_YOUTUBE_CHOICE, sportstage)).toBe('CLOUDFLARE');
    expect(requestedProvider('FOLLOWERS', DEFAULT_YOUTUBE_CHOICE, sportstage)).toBe('CLOUDFLARE');
    expect(requestedProvider('PUBLIC', { ...DEFAULT_YOUTUBE_CHOICE, enabled: false }, sportstage)).toBe('CLOUDFLARE');
  });

  it('requires the made-for-kids answer and public consent', () => {
    expect(youtubeSetupMissing('YOUTUBE', DEFAULT_YOUTUBE_CHOICE)).toMatch(/made for kids/);
    expect(youtubeSetupMissing('YOUTUBE', { ...DEFAULT_YOUTUBE_CHOICE, madeForKids: true })).toMatch(/public on YouTube/);
    expect(youtubeSetupMissing('YOUTUBE', answered)).toBeUndefined();
    expect(youtubeSetupMissing('CLOUDFLARE', DEFAULT_YOUTUBE_CHOICE)).toBeUndefined();
  });

  it('consent says the video is public on YouTube and stays there', () => {
    expect(YOUTUBE_PUBLIC_CONSENT).toMatch(/public/);
    expect(YOUTUBE_PUBLIC_CONSENT).toMatch(/stays there/);
  });
});

describe('buildCreateRequest', () => {
  it('keeps Cloudflare requests exactly as before', () => {
    expect(buildCreateRequest({ matchId: 'm', sport: 'CRICKET', visibility: 'PUBLIC', provider: 'CLOUDFLARE', choice: answered }))
      .toEqual({ matchId: 'm', visibility: 'PUBLIC' });
    expect(buildCreateRequest({ matchId: 'm', sport: 'BADMINTON', visibility: 'TOURNAMENT', provider: 'CLOUDFLARE', choice: answered }))
      .toEqual({ matchId: 'm', visibility: 'TOURNAMENT', sport: 'BADMINTON' });
  });

  it('adds the YouTube fields for cricket and badminton', () => {
    expect(buildCreateRequest({ matchId: 'm', sport: 'CRICKET', visibility: 'PUBLIC', provider: 'YOUTUBE', choice: answered }))
      .toEqual({ matchId: 'm', visibility: 'PUBLIC', provider: 'YOUTUBE', madeForKids: false, latency: 'low' });
    expect(buildCreateRequest({ matchId: 'm', sport: 'BADMINTON', visibility: 'PUBLIC', provider: 'YOUTUBE', choice: { ...answered, madeForKids: true, latency: 'ultraLow' } }))
      .toEqual({ matchId: 'm', visibility: 'PUBLIC', sport: 'BADMINTON', provider: 'YOUTUBE', madeForKids: true, latency: 'ultraLow' });
  });

  it('never asks for YouTube on a non-public audience', () => {
    expect(buildCreateRequest({ matchId: 'm', sport: 'CRICKET', visibility: 'TOURNAMENT', provider: 'YOUTUBE', choice: answered }))
      .toEqual({ matchId: 'm', visibility: 'TOURNAMENT' });
  });

  it('refuses to send a YouTube request without the made-for-kids answer', () => {
    expect(() => buildCreateRequest({ matchId: 'm', sport: 'CRICKET', visibility: 'PUBLIC', provider: 'YOUTUBE', choice: DEFAULT_YOUTUBE_CHOICE })).toThrow();
  });
});

describe('members-only fallback audience', () => {
  it('prefers tournament or competition members, else the narrowest non-public audience', () => {
    expect(membersOnlyVisibility(visibilityOptions(true))).toBe('TOURNAMENT');
    expect(membersOnlyVisibility(visibilityOptions(false))).toBe('FOLLOWERS');
    expect(membersOnlyVisibility(sportVisibilityOptions('BADMINTON', { friendly: false, competitionPublic: true }))).toBe('TOURNAMENT');
    expect(membersOnlyVisibility(undefined)).toBeUndefined();
  });
});

describe('created stream', () => {
  it('reads the provider the server used', () => {
    expect(createdProvider({})).toBe('CLOUDFLARE');
    expect(createdProvider({ provider: 'YOUTUBE' })).toBe('YOUTUBE');
  });

  it('tells the streamer which channel carries the stream', () => {
    const youtube = { videoId: 'v', embeddable: true, watchUrl: 'w', latency: 'low' as const };
    expect(youtubeLiveNotice({ provider: 'YOUTUBE', youtube: { ...youtube, channelKind: 'ORGANISER', channelTitle: 'Club TV' } })).toMatch(/your channel "Club TV"/);
    expect(youtubeLiveNotice({ provider: 'YOUTUBE', youtube: { ...youtube, channelKind: 'SPORTSTAGE' } })).toMatch(/SportStage YouTube channel/);
    expect(youtubeLiveNotice({ provider: 'CLOUDFLARE' })).toBeUndefined();
  });
});

describe('YouTube availability (server switch and SportStage channel)', () => {
  it('does not offer YouTube when the service is off or unknown', () => {
    const cases = [
      undefined,
      { status: 'NOT_CONNECTED' as const },
      { ...ready, serviceAvailable: undefined },
      { ...ready, serviceAvailable: false },
      { ...notConnected, serviceAvailable: false },
    ];
    for (const connection of cases) {
      const destination = youtubeDestination(connection);
      expect(destination.kind).toBe('OFF');
      expect(youtubeOffered('PUBLIC', destination)).toBe(false);
      expect(requestedProvider('PUBLIC', DEFAULT_YOUTUBE_CHOICE, destination)).toBe('CLOUDFLARE');
      // Even an explicit earlier "on" cannot ask for YouTube.
      expect(requestedProvider('PUBLIC', { ...answered, enabled: true }, destination)).toBe('CLOUDFLARE');
    }
  });

  it("keeps Cloudflare by default when the streamer's channel is not ready and the SportStage channel is unavailable", () => {
    for (const fallbackAvailable of [undefined, false]) {
      for (const connection of [{ ...notConnected, fallbackAvailable }, { ...ready, embedReady: false, fallbackAvailable }, { ...ready, liveReady: false, fallbackAvailable }]) {
        const destination = youtubeDestination(connection);
        expect(destination).toMatchObject({ kind: 'SPORTSTAGE', defaultOn: false });
        expect(destination.title).toMatch(/unavailable/);
        expect(destination.detail).toMatch(/SportStage YouTube channel is unavailable/);
        expect(youtubeOffered('PUBLIC', destination)).toBe(true);
        expect(requestedProvider('PUBLIC', DEFAULT_YOUTUBE_CHOICE, destination)).toBe('CLOUDFLARE');
        // The streamer may still opt in (the organiser's channel may be ready server-side).
        expect(requestedProvider('PUBLIC', { ...answered, enabled: true }, destination)).toBe('YOUTUBE');
      }
    }
  });

  it("defaults YouTube on when the streamer's channel is ready, whatever the fallback", () => {
    for (const fallbackAvailable of [undefined, false, true]) {
      const destination = youtubeDestination({ ...ready, fallbackAvailable });
      expect(destination).toMatchObject({ kind: 'ORGANISER', defaultOn: true });
      expect(requestedProvider('PUBLIC', DEFAULT_YOUTUBE_CHOICE, destination)).toBe('YOUTUBE');
    }
  });

  it('defaults YouTube on through the SportStage channel when it is available', () => {
    const destination = youtubeDestination(notConnected);
    expect(destination).toMatchObject({ kind: 'SPORTSTAGE', title: 'SportStage YouTube channel', defaultOn: true });
  });

  it('still refuses a blocked channel when the service is on', () => {
    expect(youtubeDestination({ ...ready, liveBlocked: true }).kind).toBe('BLOCKED');
  });
});

describe('burned-in score flag on the create request', () => {
  it('adds burnedInScore only when true, for Cloudflare and YouTube', () => {
    expect(buildCreateRequest({ matchId: 'm', sport: 'CRICKET', visibility: 'PUBLIC', provider: 'CLOUDFLARE', choice: answered, burnedInScore: true }))
      .toEqual({ matchId: 'm', visibility: 'PUBLIC', burnedInScore: true });
    expect(buildCreateRequest({ matchId: 'm', sport: 'BADMINTON', visibility: 'PUBLIC', provider: 'YOUTUBE', choice: answered, burnedInScore: true }))
      .toEqual({ matchId: 'm', visibility: 'PUBLIC', sport: 'BADMINTON', burnedInScore: true, provider: 'YOUTUBE', madeForKids: false, latency: 'low' });
    expect(buildCreateRequest({ matchId: 'm', sport: 'CRICKET', visibility: 'TOURNAMENT', provider: 'CLOUDFLARE', choice: answered, burnedInScore: false }))
      .toEqual({ matchId: 'm', visibility: 'TOURNAMENT' });
  });
});
