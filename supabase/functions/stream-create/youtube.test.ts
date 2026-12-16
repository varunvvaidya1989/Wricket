import { describe, expect, it } from 'vitest';

import {
  BILLING_OWNER, CONNECTION, MATCH, SPORT_MATCH, YT_KEY, connectionRow, deps, fakeStore, fakeYouTube, post, read, streamRow, youtubeRow,
} from '../_shared/streaming/testing';
import { FallbackFullError } from '../_shared/streaming/store.mjs';
import { YouTubeApiError } from '../_shared/youtube/errors.mjs';
import { createStreamCreateHandler } from './handler.mjs';

const YT = { matchId: MATCH, visibility: 'PUBLIC', provider: 'YOUTUBE', madeForKids: false };
const ready = () => ({ [BILLING_OWNER]: connectionRow() });

async function create(d: Parameters<typeof createStreamCreateHandler>[0], body: Record<string, unknown> = YT) {
  return read(await createStreamCreateHandler(d)(post(body)));
}

describe('stream-create with provider YOUTUBE', () => {
  it('validates PUBLIC, madeForKids, latency and provider', async () => {
    const d = deps({ youtube: fakeYouTube() });
    for (const body of [
      { ...YT, visibility: 'TOURNAMENT' }, { ...YT, madeForKids: undefined }, { ...YT, madeForKids: 'no' },
      { ...YT, latency: 'fast' }, { ...YT, provider: 'TWITCH' }, { ...YT, burnedInScore: 'yes' },
    ]) expect(await create(d, body), JSON.stringify(body)).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
    expect(d.store.insertStream).not.toHaveBeenCalled();
  });

  it('refuses with YOUTUBE_UNAVAILABLE when YouTube is not configured or switched off', async () => {
    for (const youtube of [null, fakeYouTube({ enabled: false })]) {
      const d = deps({ youtube });
      expect(await create(d)).toMatchObject({ status: 409, body: { code: 'YOUTUBE_UNAVAILABLE' } });
      expect(d.store.insertStream).not.toHaveBeenCalled();
    }
  });

  it('streams to the organiser\'s ready channel and returns the YouTube fields, never ids or keys of the ingest', async () => {
    const youtube = fakeYouTube({ connections: ready() });
    const d = deps({ youtube });
    const result = await create(d, { ...YT, latency: 'ultraLow', madeForKids: true, burnedInScore: true });
    expect(result.status).toBe(200);
    expect(result.body.stream).toMatchObject({
      provider: 'YOUTUBE', visibility: 'PUBLIC', status: 'CREATED', burnedInScore: true,
      youtube: { videoId: 'yt-video-0001', channelKind: 'ORGANISER', channelTitle: 'Club TV', embeddable: true, latency: 'ultraLow', watchUrl: 'https://www.youtube.com/watch?v=yt-video-0001' },
    });
    expect(JSON.stringify(result.body)).not.toMatch(/yt-stream|stream_id|connection|made_for_kids|rtmps|streamKey/i);
    expect(youtube.createLive).toHaveBeenCalledWith({ kind: 'ORGANISER', connectionId: CONNECTION }, expect.objectContaining({
      title: 'Alpha XI vs Beta CC · Winter Cup · SportStage', madeForKids: true, latency: 'ultraLow',
    }));
    expect(d.store.insertStream).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'YOUTUBE', youtube_channel_kind: 'ORGANISER', youtube_connection_id: CONNECTION, youtube_made_for_kids: true, burned_in_score: true,
    }));
    expect(d.store.rows[0]).toMatchObject({ youtube_stream_id: 'yt-stream-0001', playback_url: null, provider_input_id: null });
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();
    expect(result.body.usage).toMatchObject({ remainingMinutes: 500 });
  });

  it('never falls back when the organiser\'s channel is blocked', async () => {
    const youtube = fakeYouTube({ connections: { [BILLING_OWNER]: connectionRow({ live_blocked: true, live_ready: false }) } });
    const d = deps({ youtube });
    const result = await create(d);
    expect(result).toMatchObject({ status: 409, body: { code: 'YOUTUBE_UNAVAILABLE', error: expect.stringMatching(/restricted/) } });
    expect(youtube.createLive).not.toHaveBeenCalled();
    expect(d.store.insertStream).not.toHaveBeenCalled();
  });

  it('never falls back when YouTube reports the block during creation', async () => {
    const youtube = fakeYouTube({ connections: ready() });
    youtube.createLive.mockRejectedValueOnce(new YouTubeApiError(403, 'livePermissionBlocked', 'liveBroadcasts.insert'));
    const d = deps({ youtube });
    expect(await create(d)).toMatchObject({ status: 409, body: { code: 'YOUTUBE_UNAVAILABLE' } });
    expect(youtube.createLive).toHaveBeenCalledTimes(1);
    expect(youtube.connections[BILLING_OWNER]).toMatchObject({ live_blocked: true });
    expect(d.store.rows[0]).toMatchObject({ status: 'FAILED', end_reason: 'PROVIDER' });
  });

  it('uses the SportStage channel when the organiser has no channel, cannot embed, is not live-enabled or must reconnect', async () => {
    for (const connection of [null, connectionRow({ embed_ready: false }), connectionRow({ live_ready: false }), connectionRow({ status: 'NEEDS_RECONNECT' })]) {
      const youtube = fakeYouTube({ connections: connection ? { [BILLING_OWNER]: connection } : {} });
      const result = await create(deps({ youtube }));
      expect(result.body.stream, JSON.stringify(connection)).toMatchObject({ youtube: { channelKind: 'SPORTSTAGE', channelTitle: 'SportStage' } });
      expect(youtube.createLive).toHaveBeenCalledWith({ kind: 'SPORTSTAGE', connectionId: null }, expect.any(Object));
    }
  });

  it('retries once on the SportStage channel when the organiser channel refuses embedding', async () => {
    const youtube = fakeYouTube({ connections: ready() });
    youtube.createLive.mockRejectedValueOnce(new YouTubeApiError(400, 'invalidEmbedSetting', 'liveBroadcasts.insert'));
    const d = deps({ youtube });
    const result = await create(d);
    expect(result.body.stream).toMatchObject({ youtube: { channelKind: 'SPORTSTAGE' } });
    expect(youtube.createLive.mock.calls.map(([channel]) => channel.kind)).toEqual(['ORGANISER', 'SPORTSTAGE']);
    expect(youtube.markConnection).toHaveBeenCalledWith(CONNECTION, { embed_ready: false });
    expect(d.store.rows[0]).toMatchObject({ youtube_connection_id: null, youtube_channel_kind: 'SPORTSTAGE' });

    // Only once: a second failure fails the row.
    const twice = fakeYouTube({ connections: ready() });
    twice.createLive.mockRejectedValueOnce(new YouTubeApiError(400, 'invalidEmbedSetting')).mockRejectedValueOnce(new YouTubeApiError(400, 'invalidEmbedSetting'));
    const d2 = deps({ youtube: twice });
    expect(await create(d2)).toMatchObject({ status: 502, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(twice.createLive).toHaveBeenCalledTimes(2);
    expect(d2.store.rows[0]).toMatchObject({ status: 'FAILED' });
  });

  it('caps the SportStage channel at 8 active streams and honours the fallback switch', async () => {
    const others = Array.from({ length: 8 }, (_, i) => youtubeRow({ id: `00000000-0000-4000-8000-00000000e10${i}`, match_id: `00000000-0000-4000-8000-00000000e20${i}`, status: 'LIVE' }));
    const full = deps({ store: fakeStore(others), youtube: fakeYouTube() });
    expect(await create(full)).toMatchObject({ status: 409, body: { code: 'YOUTUBE_UNAVAILABLE', error: expect.stringMatching(/busy/) } });
    others[0].status = 'ENDED';
    expect((await create(deps({ store: fakeStore(others), youtube: fakeYouTube() }))).status).toBe(200);
    expect(await create(deps({ youtube: fakeYouTube({ fallbackEnabled: false }) }))).toMatchObject({ status: 409, body: { code: 'YOUTUBE_UNAVAILABLE' } });
    // The organiser's own channel does not count against the cap.
    expect((await create(deps({ store: fakeStore(others.map(row => ({ ...row, status: 'LIVE' }))), youtube: fakeYouTube({ connections: ready() }) }))).status).toBe(200);
  });

  it('keeps every existing check (permission, finished match, rate limit, minutes)', async () => {
    const forbidden = deps({ youtube: fakeYouTube() });
    forbidden.auth.canStream.mockResolvedValueOnce(false);
    expect((await create(forbidden)).body.code).toBe('FORBIDDEN');
    expect((await create(deps({ store: fakeStore([], { [MATCH]: 'COMPLETED' }), youtube: fakeYouTube() }))).body.code).toBe('INVALID_REQUEST');
    const broke = deps({ youtube: fakeYouTube() });
    broke.store.getUsage.mockResolvedValue({ allowance_minutes: 600, used_minutes: 600, remaining_minutes: 0, period_ends_at: '2027-01-01T00:00:00Z' });
    expect((await create(broke)).body.code).toBe('MINUTES_BUDGET_EXCEEDED');
    expect(broke.youtube.createLive).not.toHaveBeenCalled();
  });

  it('is idempotent and finishes a row whose first attempt was interrupted', async () => {
    const existing = youtubeRow({ status: 'LIVE' });
    const d = deps({ store: fakeStore([existing]), youtube: fakeYouTube() });
    expect((await create(d)).body.stream).toMatchObject({ id: existing.id, youtube: { videoId: existing.youtube_video_id } });
    expect(d.youtube.createLive).not.toHaveBeenCalled();

    const pending = youtubeRow({ youtube_video_id: null, youtube_stream_id: null, youtube_made_for_kids: true });
    const d2 = deps({ store: fakeStore([pending]), youtube: fakeYouTube() });
    // Even a Cloudflare-style request (no provider) finishes the YouTube row with its stored declaration.
    expect((await create(d2, { matchId: MATCH, visibility: 'PUBLIC' })).body.stream).toMatchObject({ provider: 'YOUTUBE', youtube: { videoId: 'yt-video-0001' } });
    expect(d2.youtube.createLive).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ madeForKids: true }));
  });

  it('drops its broadcast when a concurrent request attached one first', async () => {
    const pending = youtubeRow({ youtube_video_id: null, youtube_stream_id: null });
    const store = fakeStore([pending]);
    const youtube = fakeYouTube();
    youtube.createLive.mockImplementationOnce(async () => {
      pending.youtube_video_id = 'yt-video-9999';
      return { videoId: 'yt-video-0001', streamId: 'yt-stream-0001' };
    });
    const result = await create(deps({ store, youtube }));
    expect(result.body.stream).toMatchObject({ youtube: { videoId: 'yt-video-9999' } });
    expect(youtube.deleteLive).toHaveBeenCalledWith({ kind: 'SPORTSTAGE', connectionId: null }, { videoId: 'yt-video-0001', streamId: 'yt-stream-0001' });
  });

  it('names badminton broadcasts by sport and competition only', async () => {
    const youtube = fakeYouTube();
    await create(deps({ youtube }), { ...YT, matchId: SPORT_MATCH, sport: 'BADMINTON' });
    expect(youtube.createLive).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ title: 'Badminton match · City Open · SportStage' }));
  });

  it('leaves Cloudflare requests exactly as before', async () => {
    const youtube = fakeYouTube({ connections: ready() });
    const d = deps({ youtube });
    const result = await create(d, { matchId: MATCH, visibility: 'PUBLIC' });
    expect(Object.keys(result.body.stream as object).sort()).toEqual(['createdAt', 'id', 'matchId', 'playbackUrl', 'sport', 'status', 'visibility']);
    expect(d.store.insertStream).toHaveBeenCalledWith({ match_id: MATCH, sport: 'CRICKET', created_by: expect.any(String), provider: 'CLOUDFLARE', status: 'CREATED', visibility: 'PUBLIC' });
    expect(youtube.getConnection).not.toHaveBeenCalled();
    expect(JSON.stringify(result.body)).not.toContain(YT_KEY);
    expect(streamRow().provider).toBeUndefined();
  });

  it('refuses the fallback for an account or channel recorded as blocked, even after disconnect', async () => {
    const youtube = fakeYouTube();
    youtube.blocked.add(BILLING_OWNER);
    const d = deps({ youtube });
    expect(await create(d)).toMatchObject({ status: 409, body: { code: 'YOUTUBE_UNAVAILABLE', error: expect.stringMatching(/restricted/) } });
    expect(d.store.insertStream).not.toHaveBeenCalled();

    // Also on the re-route path after an organiser-channel failure.
    const reroute = fakeYouTube({ connections: ready() });
    reroute.blocked.add(BILLING_OWNER);
    reroute.createLive.mockRejectedValueOnce(new YouTubeApiError(400, 'invalidEmbedSetting'));
    const d2 = deps({ youtube: reroute });
    expect((await create(d2)).body.code).toBe('YOUTUBE_UNAVAILABLE');
    expect(reroute.createLive).toHaveBeenCalledTimes(1);
  });

  it('answers "busy" when the database cap wins a race, on insert and on re-route', async () => {
    const d = deps({ youtube: fakeYouTube() });
    d.store.insertStream.mockRejectedValueOnce(new FallbackFullError());
    expect(await create(d)).toMatchObject({ status: 409, body: { code: 'YOUTUBE_UNAVAILABLE', error: expect.stringMatching(/busy/) } });

    const youtube = fakeYouTube({ connections: ready() });
    youtube.createLive.mockRejectedValueOnce(new YouTubeApiError(400, 'invalidEmbedSetting'));
    const d2 = deps({ youtube });
    d2.store.updateStream.mockRejectedValueOnce(new FallbackFullError());
    expect(await create(d2)).toMatchObject({ status: 409, body: { code: 'YOUTUBE_UNAVAILABLE', error: expect.stringMatching(/busy/) } });
    expect(d2.store.rows[0]).toMatchObject({ status: 'FAILED' });
  });

  it('deletes the broadcast when storing its ids fails', async () => {
    const youtube = fakeYouTube();
    const d = deps({ youtube });
    d.store.updateStream.mockRejectedValueOnce(new Error('database down'));
    expect((await create(d)).status).toBe(503);
    expect(youtube.deleteLive).toHaveBeenCalledWith({ kind: 'SPORTSTAGE', connectionId: null }, { videoId: 'yt-video-0001', streamId: 'yt-stream-0001' });
  });

  it('does not provision a pending row once YouTube is switched off', async () => {
    const pending = youtubeRow({ youtube_video_id: null, youtube_stream_id: null });
    const youtube = fakeYouTube({ enabled: false });
    const d = deps({ store: fakeStore([pending]), youtube });
    expect((await create(d, { matchId: MATCH, visibility: 'PUBLIC' })).body.code).toBe('YOUTUBE_UNAVAILABLE');
    expect(youtube.createLive).not.toHaveBeenCalled();
  });

  it('sets burned_in_score from the current request when a stream is reused', async () => {
    const existing = youtubeRow({ status: 'LIVE', burned_in_score: true });
    const d = deps({ store: fakeStore([existing]), youtube: fakeYouTube() });
    const off = await create(d);
    expect((off.body.stream as Record<string, unknown>).burnedInScore).toBeUndefined();
    expect(existing.burned_in_score).toBe(false);
    expect((await create(d, { ...YT, burnedInScore: true })).body.stream).toMatchObject({ burnedInScore: true });
    // Cloudflare rows too.
    const cf = streamRow({ status: 'LIVE', burned_in_score: true });
    const d2 = deps({ store: fakeStore([cf]) });
    await create(d2, { matchId: MATCH, visibility: 'TOURNAMENT' });
    expect(cf.burned_in_score).toBe(false);
  });
});
