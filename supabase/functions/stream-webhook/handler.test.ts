import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { INPUT, NOW, fakeCloudflare, fakeStore, read, streamRow } from '../_shared/streaming/testing';
import type { StreamRow } from '../_shared/streaming/types.d.mts';
import { createStreamWebhookHandler } from './handler.mjs';

const STREAM_SECRET = 'stream-webhook-secret';
const NOTIFY_SECRET = 'notification-webhook-secret';
const nowSeconds = Math.floor(NOW.getTime() / 1000);
const RECORDING = '0123456789abcdef0123456789abcdef';

function setup(rows: StreamRow[] = [streamRow()], overrides: Partial<Parameters<typeof createStreamWebhookHandler>[0]> = {}) {
  const store = fakeStore(rows);
  const cloudflare = fakeCloudflare();
  const handler = createStreamWebhookHandler({
    store, cloudflare, streamWebhookSecret: STREAM_SECRET, notificationWebhookSecret: NOTIFY_SECRET, now: () => NOW, ...overrides,
  });
  return { store, cloudflare, handler };
}

function signedVideo(video: unknown, { time = nowSeconds, secret = STREAM_SECRET } = {}) {
  const raw = JSON.stringify(video);
  const sig = createHmac('sha256', secret).update(`${time}.${raw}`).digest('hex');
  return new Request('https://example.test/stream-webhook', { method: 'POST', body: raw, headers: { 'webhook-signature': `time=${time},sig1=${sig}` } });
}

function notification(eventType: string, { secret = NOTIFY_SECRET, ts = nowSeconds, inputId = INPUT, errorCode }: { secret?: string; ts?: number; inputId?: string; errorCode?: string } = {}) {
  const errored = errorCode ? { live_input_errored: { error: { code: errorCode, message: 'test' } } } : {};
  const body = { name: 'SportStage', text: '', data: { notification_name: 'Stream Live Input', input_id: inputId, event_type: eventType, updated_at: NOW.toISOString(), ...errored }, ts };
  return new Request('https://example.test/stream-webhook', { method: 'POST', body: JSON.stringify(body), headers: { 'cf-webhook-auth': secret } });
}

const readyVideo = { uid: RECORDING, liveInput: INPUT, readyToStream: true, status: { state: 'ready' }, playback: { hls: 'https://evil.example/x.m3u8' } };

describe('stream-webhook authentication', () => {
  it('rejects unauthenticated, wrongly signed and stale deliveries without touching the store', async () => {
    const { handler, store } = setup();
    const unsigned = new Request('https://example.test', { method: 'POST', body: JSON.stringify(readyVideo) });
    expect(await read(await handler(unsigned))).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect((await handler(signedVideo(readyVideo, { secret: 'wrong' }))).status).toBe(401);
    const tampered = signedVideo(readyVideo);
    const forged = new Request(tampered.url, { method: 'POST', body: JSON.stringify({ ...readyVideo, liveInput: 'a'.repeat(32) }), headers: tampered.headers });
    expect((await handler(forged)).status).toBe(401);
    expect(await read(await handler(signedVideo(readyVideo, { time: nowSeconds - 301 })))).toMatchObject({ status: 401, body: { error: 'Stale webhook.' } });
    expect((await handler(signedVideo(readyVideo, { time: nowSeconds + 301 }))).status).toBe(401);
    const garbage = new Request('https://example.test', { method: 'POST', body: '{}', headers: { 'webhook-signature': 'time=abc,sig1=zz' } });
    expect((await handler(garbage)).status).toBe(401);
    expect((await handler(notification('live_input.connected', { secret: 'wrong' }))).status).toBe(401);
    expect((await handler(notification('live_input.connected', { ts: nowSeconds - 901 }))).status).toBe(401);
    expect((await handler(notification('live_input.connected', { ts: nowSeconds + 901 }))).status).toBe(401);
    expect(store.findStreamByInputId).not.toHaveBeenCalled();
    expect(store.updateStream).not.toHaveBeenCalled();
  });

  it('fails closed when a webhook secret is not configured', async () => {
    const noStreamSecret = setup(undefined, { streamWebhookSecret: null });
    expect(await read(await noStreamSecret.handler(signedVideo(readyVideo)))).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    const noNotifySecret = setup(undefined, { notificationWebhookSecret: null });
    expect((await noNotifySecret.handler(notification('live_input.connected'))).status).toBe(503);
    const noCloudflare = setup(undefined, { cloudflare: null });
    expect((await noCloudflare.handler(notification('live_input.connected'))).status).toBe(503);
  });

  it('accepts only POST', async () => {
    expect((await setup().handler(new Request('https://example.test', { method: 'GET' }))).status).toBe(405);
  });
});

describe('stream-webhook live input events', () => {
  it('maps connected to LIVE and records the first start time', async () => {
    const { handler, store } = setup();
    expect(await read(await handler(notification('live_input.connected')))).toMatchObject({ status: 200, body: { outcome: 'live' } });
    expect(store.rows[0]).toMatchObject({ status: 'LIVE', started_at: NOW.toISOString() });
    const earlier = '2026-12-14T09:10:00.000Z';
    store.rows[0].started_at = earlier;
    store.rows[0].status = 'RECONNECTING';
    await handler(notification('live_input.connected'));
    expect(store.rows[0]).toMatchObject({ status: 'LIVE', started_at: earlier });
  });

  it('maps disconnected to RECONNECTING only from LIVE', async () => {
    const { handler, store } = setup([streamRow({ status: 'LIVE' })]);
    expect(await read(await handler(notification('live_input.disconnected')))).toMatchObject({ body: { outcome: 'reconnecting' } });
    expect(store.rows[0].status).toBe('RECONNECTING');
    const created = setup([streamRow({ status: 'CREATED' })]);
    expect(await read(await created.handler(notification('live_input.disconnected')))).toMatchObject({ body: { outcome: 'ignored' } });
    expect(created.store.rows[0].status).toBe('CREATED');
  });

  it('leaves a live stream live on non-fatal errors, which are never followed by connected', async () => {
    const { handler, store } = setup([streamRow({ status: 'LIVE' })]);
    for (const errorCode of ['ERR_GOP_OUT_OF_RANGE', 'ERR_UNHEALTHY', 'ERR_LIVE_INPUT_LLHLS_INCOMPATIBLE']) {
      expect(await read(await handler(notification('live_input.errored', { errorCode })))).toMatchObject({ status: 200, body: { outcome: 'warning' } });
    }
    expect(store.rows[0]).toMatchObject({ status: 'LIVE', last_error_code: 'ERR_LIVE_INPUT_LLHLS_INCOMPATIBLE', last_error_at: NOW.toISOString() });
    // Only the error record is written; the status is untouched.
    for (const [, patch] of store.updateStream.mock.calls) expect(Object.keys(patch).sort()).toEqual(['last_error_at', 'last_error_code', 'updated_at']);
  });

  it('records errors on ended streams too, and ERR_UNKNOWN for a missing or malformed code', async () => {
    const { handler, store } = setup([streamRow({ status: 'ENDED', ended_at: NOW.toISOString() })]);
    expect(await read(await handler(notification('live_input.errored')))).toMatchObject({ body: { outcome: 'ignored' } });
    expect(store.rows[0]).toMatchObject({ status: 'ENDED', last_error_code: 'ERR_UNKNOWN' });
    await handler(notification('live_input.errored', { errorCode: 'bad code; drop table' }));
    expect(store.rows[0].last_error_code).toBe('ERR_UNKNOWN');
  });

  it('maps a fatal errored to RECONNECTING so a publisher that keeps sending recovers', async () => {
    const { handler, store } = setup([streamRow({ status: 'LIVE' })]);
    expect(await read(await handler(notification('live_input.errored', { errorCode: 'ERR_UNSUPPORTED_VIDEO_CODEC' })))).toMatchObject({ body: { outcome: 'reconnecting' } });
    expect(store.rows[0]).toMatchObject({ status: 'RECONNECTING', ended_at: null, last_error_code: 'ERR_UNSUPPORTED_VIDEO_CODEC' });
    expect(await read(await handler(notification('live_input.connected')))).toMatchObject({ body: { outcome: 'live' } });
    expect(store.rows[0].status).toBe('LIVE');
  });

  it('never revives an ended stream and ignores unknown inputs or events', async () => {
    const { handler, store } = setup([streamRow({ status: 'ENDED', ended_at: NOW.toISOString() })]);
    expect(await read(await handler(notification('live_input.connected')))).toMatchObject({ status: 200, body: { outcome: 'ignored' } });
    expect(await read(await handler(notification('live_input.connected', { inputId: 'b'.repeat(32) })))).toMatchObject({ body: { outcome: 'ignored' } });
    expect(await read(await handler(notification('live_input.mystery')))).toMatchObject({ body: { outcome: 'ignored' } });
    expect(store.rows[0].status).toBe('ENDED');
    expect(store.updateStream).not.toHaveBeenCalled();
  });

  it('ends a stream that reconnects after the maximum length', async () => {
    const started = new Date(NOW.getTime() - 361 * 60_000).toISOString();
    const { handler, store, cloudflare } = setup([streamRow({ status: 'RECONNECTING', started_at: started })]);
    expect(await read(await handler(notification('live_input.connected')))).toMatchObject({ body: { outcome: 'ended-max-duration' } });
    expect(cloudflare.disableLiveInput).toHaveBeenCalledWith(INPUT, expect.objectContaining({ requireSignedURLs: true }));
    expect(store.rows[0]).toMatchObject({ status: 'ENDED', end_reason: 'EXPIRED' });
  });

  it('asks Cloudflare to retry when the store fails', async () => {
    const { handler, store } = setup();
    store.findStreamByInputId.mockRejectedValueOnce(new Error('db down'));
    expect(await read(await handler(notification('live_input.connected')))).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
  });
});

describe('stream-webhook recordings', () => {
  it('sets the replay URL from our own customer code when a recording is ready', async () => {
    const { handler, store } = setup([streamRow({ status: 'ENDED', ended_at: NOW.toISOString() })]);
    expect(await read(await handler(signedVideo(readyVideo)))).toMatchObject({ status: 200, body: { outcome: 'replay-ready' } });
    expect(store.rows[0]).toMatchObject({
      replay_url: `https://customer-code1.cloudflarestream.com/${RECORDING}/manifest/video.m3u8`, recording_id: RECORDING, status: 'ENDED',
    });
  });

  it('ignores recordings that are not ready or not from a known live input', async () => {
    const { handler, store } = setup();
    for (const video of [{ ...readyVideo, status: { state: 'inprogress' } }, { ...readyVideo, readyToStream: false },
      { ...readyVideo, liveInput: undefined }, { ...readyVideo, liveInput: 'c'.repeat(32) }]) {
      expect(await read(await handler(signedVideo(video)))).toMatchObject({ status: 200, body: { outcome: 'ignored' } });
    }
    expect(store.rows[0].replay_url).toBeNull();
  });
});
