import { describe, expect, it } from 'vitest';

import { createStreamAdminEndHandler } from '../../stream-admin-end/handler.mjs';
import { createStreamCredentialsHandler } from '../../stream-credentials/handler.mjs';
import { createStreamEndHandler } from '../../stream-end/handler.mjs';
import { createStreamPlaybackHandler } from '../../stream-playback/handler.mjs';
import { createStreamSweepHandler } from '../../stream-sweep/handler.mjs';
import { YouTubeApiError } from '../youtube/errors.mjs';
import {
  CONNECTION, NOW, STREAM, VIDEO, YT_KEY, YT_STREAM, deps, fakeAuth, fakeCloudflare, fakeStore, fakeYouTube, post, read, streamRow, youtubeRow,
} from './testing';

const WATCH = `https://www.youtube.com/watch?v=${VIDEO}`;
const SWEEP_SECRET = 's'.repeat(40);

describe('stream-credentials for YouTube rows', () => {
  it('returns the YouTube RTMPS address and key with the usual shape, never logging it', async () => {
    const d = deps({ store: fakeStore([youtubeRow({ youtube_channel_kind: 'ORGANISER', youtube_connection_id: CONNECTION })]), youtube: fakeYouTube() });
    const result = await read(await createStreamCredentialsHandler(d)(post({ streamId: STREAM })));
    expect(result).toEqual({ status: 200, body: { rtmpsUrl: 'rtmps://a.rtmps.youtube.com/live2', streamKey: YT_KEY, expiresAt: '2026-12-14T10:05:00.000Z' } });
    expect(d.youtube.getIngest).toHaveBeenCalledWith({ kind: 'ORGANISER', connectionId: CONNECTION }, YT_STREAM);
    expect(d.cloudflare.getIngest).not.toHaveBeenCalled();
    expect(JSON.stringify(d.log.mock.calls)).not.toContain(YT_KEY);
  });

  it('keeps the same authorisation and states', async () => {
    const forbidden = deps({ store: fakeStore([youtubeRow()]), youtube: fakeYouTube(), auth: fakeAuth({ allowed: false }) });
    expect((await read(await createStreamCredentialsHandler(forbidden)(post({ streamId: STREAM })))).body.code).toBe('FORBIDDEN');
    expect(forbidden.youtube.getIngest).not.toHaveBeenCalled();
    const ended = deps({ store: fakeStore([youtubeRow({ status: 'ENDED', ended_at: NOW.toISOString() })]), youtube: fakeYouTube() });
    expect((await read(await createStreamCredentialsHandler(ended)(post({ streamId: STREAM })))).body.code).toBe('ALREADY_ENDED');
    const pending = deps({ store: fakeStore([youtubeRow({ youtube_stream_id: null })]), youtube: fakeYouTube() });
    expect((await read(await createStreamCredentialsHandler(pending)(post({ streamId: STREAM })))).body.code).toBe('PROVIDER_UNAVAILABLE');
    const unconfigured = deps({ store: fakeStore([youtubeRow()]), youtube: null });
    expect((await read(await createStreamCredentialsHandler(unconfigured)(post({ streamId: STREAM })))).body.code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('maps a YouTube failure to 502 without details', async () => {
    const youtube = fakeYouTube();
    youtube.getIngest.mockRejectedValueOnce(new YouTubeApiError(500, 'backendError', 'liveStreams.list'));
    const d = deps({ store: fakeStore([youtubeRow()]), youtube });
    expect(await read(await createStreamCredentialsHandler(d)(post({ streamId: STREAM })))).toMatchObject({ status: 502, body: { code: 'PROVIDER_UNAVAILABLE' } });
  });
});

describe('stream-end and stream-admin-end for YouTube rows', () => {
  it('completes the broadcast, ends the row and sets replay_url to the watch URL', async () => {
    const d = deps({ store: fakeStore([youtubeRow({ status: 'LIVE', started_at: '2026-12-14T09:10:00.000Z' })]), youtube: fakeYouTube() });
    const result = await read(await createStreamEndHandler(d)(post({ streamId: STREAM })));
    expect(result.body.stream).toMatchObject({ status: 'ENDED', endReason: 'USER', replayUrl: WATCH, provider: 'YOUTUBE' });
    expect(d.youtube.endBroadcast).toHaveBeenCalledWith({ kind: 'SPORTSTAGE', connectionId: null }, VIDEO);
    expect(d.cloudflare.disableLiveInput).not.toHaveBeenCalled();
    // Idempotent.
    expect((await read(await createStreamEndHandler(d)(post({ streamId: STREAM })))).body.stream).toMatchObject({ status: 'ENDED' });
    expect(d.youtube.endBroadcast).toHaveBeenCalledTimes(1);
  });

  it('sets no replay for a broadcast that never went live (deleted)', async () => {
    const youtube = fakeYouTube();
    youtube.endBroadcast.mockResolvedValueOnce('deleted');
    const d = deps({ store: fakeStore([youtubeRow()]), youtube });
    const result = await read(await createStreamEndHandler(d)(post({ streamId: STREAM })));
    expect(result.body.stream).toMatchObject({ status: 'ENDED' });
    expect((result.body.stream as Record<string, unknown>).replayUrl).toBeUndefined();
  });

  it('keeps the row active when YouTube is unreachable, so the caller retries', async () => {
    const youtube = fakeYouTube();
    youtube.endBroadcast.mockRejectedValueOnce(new YouTubeApiError(503, 'backendError'));
    const d = deps({ store: fakeStore([youtubeRow({ status: 'LIVE' })]), youtube });
    expect((await read(await createStreamEndHandler(d)(post({ streamId: STREAM })))).status).toBe(502);
    expect(d.store.rows[0].status).toBe('LIVE');
  });

  it('still ends locally when the organiser disconnected', async () => {
    const youtube = fakeYouTube();
    youtube.endBroadcast.mockRejectedValueOnce(new YouTubeApiError(404, 'connectionMissing'));
    const d = deps({ store: fakeStore([youtubeRow({ status: 'LIVE', started_at: '2026-12-14T09:10:00.000Z', youtube_channel_kind: 'ORGANISER' })]), youtube });
    expect((await read(await createStreamEndHandler(d)(post({ streamId: STREAM })))).body.stream).toMatchObject({ status: 'ENDED', replayUrl: WATCH });
  });

  it('admin end completes the broadcast with reason ADMIN', async () => {
    const d = deps({ store: fakeStore([youtubeRow({ status: 'LIVE', started_at: '2026-12-14T09:10:00.000Z' })]), youtube: fakeYouTube(), auth: fakeAuth({ admin: true }) });
    const result = await read(await createStreamAdminEndHandler(d)(post({ streamId: STREAM, reason: 'Inappropriate' })));
    expect(result.body.stream).toMatchObject({ status: 'ENDED', endReason: 'ADMIN', replayUrl: WATCH });
    expect(d.youtube.endBroadcast).toHaveBeenCalledTimes(1);
  });
});

describe('stream-playback for YouTube rows', () => {
  it('refuses: YouTube streams play in the YouTube player', async () => {
    const d = deps({ store: fakeStore([youtubeRow({ status: 'LIVE' })]), signer: null });
    expect(await read(await createStreamPlaybackHandler(d)(post({ streamId: STREAM, kind: 'live' })))).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
  });
});

describe('stream-sweep for YouTube rows', () => {
  function sweep(rows = [youtubeRow()], youtube = fakeYouTube()) {
    const store = fakeStore(rows);
    const cloudflare = fakeCloudflare();
    const handler = createStreamSweepHandler({ store, cloudflare, youtube, sweepSecret: SWEEP_SECRET, now: () => NOW });
    const run = async () => read(await handler(new Request('https://x.test', { method: 'POST', headers: { authorization: `Bearer ${SWEEP_SECRET}` } })));
    return { store, cloudflare, youtube, run };
  }
  const recent = { created_at: '2026-12-14T09:58:00.000Z', status_changed_at: '2026-12-14T09:58:00.000Z' };

  it('marks a broadcast that went live LIVE with its start time', async () => {
    const { store, youtube, run } = sweep([youtubeRow(recent)]);
    youtube.listBroadcasts.mockResolvedValueOnce({ [VIDEO]: { id: VIDEO, lifeCycleStatus: 'live', actualStartTime: '2026-12-14T09:59:00Z', actualEndTime: null } });
    const result = await run();
    expect(result.body).toMatchObject({ youtube: { checked: 1, updated: 1, failed: 0 } });
    expect(store.rows[0]).toMatchObject({ status: 'LIVE', started_at: '2026-12-14T09:59:00Z' });
  });

  it('ends completed broadcasts with the watch URL as replay, and revoked or deleted ones as PROVIDER', async () => {
    const rows = [
      youtubeRow({ ...recent, status: 'LIVE', started_at: '2026-12-14T09:00:00.000Z' }),
      youtubeRow({ ...recent, id: '00000000-0000-4000-8000-0000000000c2', match_id: '00000000-0000-4000-8000-0000000000b9', youtube_video_id: 'yt-video-0002' }),
      youtubeRow({ ...recent, id: '00000000-0000-4000-8000-0000000000c3', match_id: '00000000-0000-4000-8000-0000000000b8', youtube_video_id: 'yt-video-0003' }),
    ];
    const { store, youtube, run } = sweep(rows);
    youtube.listBroadcasts.mockResolvedValueOnce({
      [VIDEO]: { id: VIDEO, lifeCycleStatus: 'complete', actualStartTime: null, actualEndTime: '2026-12-14T09:55:00Z' },
      'yt-video-0002': { id: 'yt-video-0002', lifeCycleStatus: 'revoked', actualStartTime: null, actualEndTime: null },
    });
    await run();
    expect(youtube.listBroadcasts).toHaveBeenCalledTimes(1);
    expect(store.rows.map(row => [row.status, row.end_reason, row.replay_url])).toEqual([
      ['ENDED', 'USER', WATCH], ['ENDED', 'PROVIDER', null], ['ENDED', 'PROVIDER', null],
    ]);
  });

  it('reads one channel per call and skips a channel it cannot read', async () => {
    const organiser = youtubeRow({ ...recent, id: '00000000-0000-4000-8000-0000000000c2', match_id: '00000000-0000-4000-8000-0000000000b9', youtube_video_id: 'yt-video-0002', youtube_channel_kind: 'ORGANISER', youtube_connection_id: CONNECTION });
    const { store, youtube, run } = sweep([youtubeRow(recent), organiser]);
    youtube.listBroadcasts.mockImplementation(async channel => {
      if (channel.kind === 'ORGANISER') throw new YouTubeApiError(503, 'backendError');
      return { [VIDEO]: { id: VIDEO, lifeCycleStatus: 'ready', actualStartTime: null, actualEndTime: null } };
    });
    const result = await run();
    expect(result).toMatchObject({ status: 200, body: { youtube: { checked: 1, updated: 0, failed: 1 } } });
    expect(store.rows.map(row => row.status)).toEqual(['CREATED', 'CREATED']);
  });

  it('ends organiser rows whose channel can no longer be read (disconnected, revoked, unreadable token)', async () => {
    for (const [reason, endReason] of [['invalid_grant', 'USER'], ['connectionMissing', 'USER'], ['tokenUnreadable', 'EXPIRED']] as const) {
      const live = youtubeRow({ ...recent, status: 'LIVE', started_at: '2026-12-14T09:00:00.000Z', youtube_channel_kind: 'ORGANISER', youtube_connection_id: null });
      const { store, youtube, run } = sweep([live]);
      youtube.listBroadcasts.mockRejectedValueOnce(new YouTubeApiError(400, reason));
      expect((await run()).body).toMatchObject({ youtube: { checked: 1, updated: 1, failed: 0 } });
      expect(store.rows[0]).toMatchObject({ status: 'ENDED', end_reason: endReason, replay_url: WATCH });
    }
  });

  it('expires a YouTube stream still not live after 15 minutes (deleting the broadcast)', async () => {
    const youtube = fakeYouTube();
    youtube.listBroadcasts.mockResolvedValueOnce({ [VIDEO]: { id: VIDEO, lifeCycleStatus: 'ready', actualStartTime: null, actualEndTime: null } });
    youtube.endBroadcast.mockResolvedValueOnce('deleted');
    const { store, run } = sweep([youtubeRow({ created_at: '2026-12-14T09:40:00.000Z' })], youtube);
    expect((await run()).body).toMatchObject({ ended: 1 });
    expect(store.rows[0]).toMatchObject({ status: 'ENDED', end_reason: 'EXPIRED', replay_url: null });
    expect(youtube.endBroadcast).toHaveBeenCalledWith({ kind: 'SPORTSTAGE', connectionId: null }, VIDEO);
  });

  it('answers exactly as before when there are no YouTube streams or YouTube is not configured', async () => {
    const { run } = sweep([streamRow({ status: 'LIVE', started_at: '2026-12-14T09:00:00.000Z' })]);
    expect((await run()).body).toEqual({ checked: 0, ended: 0, skipped: 0, failed: 0 });
    const store = fakeStore([]);
    const handler = createStreamSweepHandler({ store, cloudflare: fakeCloudflare(), sweepSecret: SWEEP_SECRET, now: () => NOW });
    const response = await handler(new Request('https://x.test', { method: 'POST', headers: { authorization: `Bearer ${SWEEP_SECRET}` } }));
    expect(await response.json()).toEqual({ checked: 0, ended: 0, skipped: 0, failed: 0 });
    expect(store.listActiveYouTubeStreams).not.toHaveBeenCalled();
  });

  it('keeps ending Cloudflare streams when the YouTube reconcile fails with any error', async () => {
    const cloudflareExpired = streamRow({ id: '00000000-0000-4000-8000-0000000000c9', match_id: '00000000-0000-4000-8000-0000000000b7', created_at: '2026-12-14T09:00:00.000Z' });
    const { store, youtube, cloudflare, run } = sweep([youtubeRow(recent), cloudflareExpired]);
    youtube.listBroadcasts.mockRejectedValue(new Error('Stored YouTube token could not be decrypted'));
    const result = await run();
    expect(result).toMatchObject({ status: 200, body: { ended: 1, youtube: { failed: 1 } } });
    expect(cloudflare.disableLiveInput).toHaveBeenCalledTimes(1);
    expect(store.rows.find(row => row.id === cloudflareExpired.id)?.status).toBe('ENDED');

    const broken = sweep([{ ...cloudflareExpired, status: 'CREATED', ended_at: null, end_reason: null }]);
    broken.store.listActiveYouTubeStreams.mockRejectedValueOnce(new Error('store down'));
    expect((await broken.run())).toMatchObject({ status: 200, body: { ended: 1 } });
  });

  it('a YouTube row that cannot be ended does not abort the run', async () => {
    const youtube = fakeYouTube();
    youtube.endBroadcast.mockRejectedValueOnce(new Error('store down'));
    youtube.listBroadcasts.mockResolvedValueOnce({ [VIDEO]: { id: VIDEO, lifeCycleStatus: 'ready', actualStartTime: null, actualEndTime: null } });
    const cloudflareExpired = streamRow({ id: '00000000-0000-4000-8000-0000000000c9', match_id: '00000000-0000-4000-8000-0000000000b7', created_at: '2026-12-14T09:00:00.000Z' });
    const { run } = sweep([youtubeRow({ created_at: '2026-12-14T09:00:00.000Z' }), cloudflareExpired], youtube);
    expect(await run()).toMatchObject({ status: 200, body: { ended: 1, failed: 1 } });
  });
});

describe('ending with an unreadable organiser token', () => {
  it('ends locally', async () => {
    const youtube = fakeYouTube();
    youtube.endBroadcast.mockRejectedValueOnce(new YouTubeApiError(500, 'tokenUnreadable'));
    const d = deps({ store: fakeStore([youtubeRow({ status: 'LIVE', started_at: '2026-12-14T09:10:00.000Z', youtube_channel_kind: 'ORGANISER' })]), youtube });
    expect((await read(await createStreamEndHandler(d)(post({ streamId: STREAM })))).body.stream).toMatchObject({ status: 'ENDED' });
  });
});
