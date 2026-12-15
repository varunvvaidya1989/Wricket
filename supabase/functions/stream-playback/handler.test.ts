import { describe, expect, it, vi } from 'vitest';

import { INPUT, NOW, STREAM, deps, fakeAuth, fakeStore, post, read, streamRow } from '../_shared/streaming/testing';
import type { PlaybackSigner } from '../_shared/streaming/types.d.mts';
import { createStreamPlaybackHandler } from './handler.mjs';

const RECORDING = '0123456789abcdef0123456789abcdef';
const EXPIRES = new Date(NOW.getTime() + 240 * 60_000).toISOString();
const nowSeconds = NOW.getTime() / 1000;

function fakeSigner() {
  return { sign: vi.fn(async (sub: string, exp: number) => `signed.${sub}.${exp}`) } satisfies PlaybackSigner;
}

function setup(rows = [streamRow({ status: 'LIVE' })], overrides: Record<string, unknown> = {}) {
  const d = { ...deps({ store: fakeStore(rows) }), signer: fakeSigner() as PlaybackSigner | null, ...overrides };
  return { d, handler: createStreamPlaybackHandler(d as Parameters<typeof createStreamPlaybackHandler>[0]) };
}

const request = (body: unknown = { streamId: STREAM, kind: 'live' }, token: string | null = 'user-jwt') => post(body, { token });

describe('stream-playback', () => {
  it('requires a signed-in caller and a valid request', async () => {
    const { handler, d } = setup();
    expect(await read(await handler(request(undefined, null)))).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    for (const body of [{ streamId: 'x', kind: 'live' }, { streamId: STREAM, kind: 'download' }, { streamId: STREAM }]) {
      expect(await read(await handler(request(body)))).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
    }
    expect(d.signer!.sign).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND when RLS hides the stream from the caller, without signing', async () => {
    const { handler, d } = setup(undefined, { auth: fakeAuth({ canView: false }) });
    expect(await read(await handler(request()))).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(d.auth.canViewStream).toHaveBeenCalledWith('user-jwt', STREAM);
    expect(d.store.getStream).not.toHaveBeenCalled();
    expect(d.signer!.sign).not.toHaveBeenCalled();
  });

  it('signs the live input of a non-public stream for playbackTokenMinutes', async () => {
    for (const visibility of ['TOURNAMENT', 'FOLLOWERS'] as const) {
      const { handler, d } = setup([streamRow({ status: 'LIVE', visibility })]);
      const result = await read(await handler(request()));
      expect(result).toEqual({ status: 200, body: {
        url: `https://customer-code1.cloudflarestream.com/signed.${INPUT}.${nowSeconds + 240 * 60}/manifest/video.m3u8`, expiresAt: EXPIRES,
      } });
      expect(d.signer!.sign).toHaveBeenCalledWith(INPUT, nowSeconds + 240 * 60, nowSeconds);
    }
  });

  it('signs the recording for replay', async () => {
    const { handler, d } = setup([streamRow({ status: 'ENDED', ended_at: NOW.toISOString(), recording_id: RECORDING })]);
    expect(await read(await handler(request({ streamId: STREAM, kind: 'replay' })))).toMatchObject({ status: 200, body: { expiresAt: EXPIRES } });
    expect(d.signer!.sign).toHaveBeenCalledWith(RECORDING, expect.any(Number), nowSeconds);
  });

  it('returns the plain URL for PUBLIC streams, even without signing secrets', async () => {
    const { handler } = setup([streamRow({ status: 'LIVE', visibility: 'PUBLIC', recording_id: RECORDING })], { signer: null });
    expect(await read(await handler(request()))).toEqual({ status: 200, body: {
      url: `https://customer-code1.cloudflarestream.com/${INPUT}/manifest/video.m3u8`, expiresAt: EXPIRES,
    } });
    expect((await read(await handler(request({ streamId: STREAM, kind: 'replay' })))).body.url).toContain(`/${RECORDING}/manifest/video.m3u8`);
  });

  it('returns PROVIDER_UNAVAILABLE for a non-public stream when signing secrets are missing', async () => {
    const { handler } = setup(undefined, { signer: null });
    expect(await read(await handler(request()))).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    const missing = setup(undefined, { cloudflare: null });
    expect(await read(await missing.handler(request()))).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
  });

  it('explains ended live streams, missing recordings and unprovisioned inputs', async () => {
    const ended = setup([streamRow({ status: 'ENDED', ended_at: NOW.toISOString() })]);
    expect(await read(await ended.handler(request()))).toMatchObject({ status: 409, body: { code: 'ALREADY_ENDED' } });
    expect(await read(await ended.handler(request({ streamId: STREAM, kind: 'replay' })))).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    const pending = setup([streamRow({ provider_input_id: null, playback_url: null })]);
    expect(await read(await pending.handler(request()))).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
  });

  it('never logs or returns the key, and redacts signing failures', async () => {
    const { handler, d } = setup();
    d.signer!.sign = vi.fn(async () => { throw new Error('private key material'); });
    const result = await read(await handler(request()));
    expect(result).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(JSON.stringify(result.body) + JSON.stringify(d.log.mock.calls)).not.toContain('private key');
  });
});
