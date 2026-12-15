import { describe, expect, it } from 'vitest';

import { ProviderError } from '../_shared/streaming/cloudflare.mjs';
import { INPUT, MATCH, NOW, STREAM, USER, deps, fakeAuth, fakeStore, post, read, streamRow } from '../_shared/streaming/testing';
import { createStreamEndHandler } from './handler.mjs';

const request = (token: string | null = 'user-jwt') => post({ streamId: STREAM }, { token });

describe('stream-end', () => {
  it('requires authentication and permission', async () => {
    const d = deps({ store: fakeStore([streamRow({ status: 'LIVE' })]) });
    expect(await read(await createStreamEndHandler(d)(request(null)))).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    const forbidden = deps({ store: fakeStore([streamRow({ status: 'LIVE' })]), auth: fakeAuth({ allowed: false }) });
    expect(await read(await createStreamEndHandler(forbidden)(request()))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(forbidden.cloudflare.disableLiveInput).not.toHaveBeenCalled();
    expect(forbidden.store.rows[0].status).toBe('LIVE');
  });

  it('disables the live input and marks the stream ENDED', async () => {
    const d = deps({ store: fakeStore([streamRow({ status: 'LIVE' })]) });
    const result = await read(await createStreamEndHandler(d)(request()));
    expect(result).toMatchObject({ status: 200, body: { stream: { id: STREAM, status: 'ENDED', endedAt: NOW.toISOString(), endReason: 'USER' } } });
    expect(d.cloudflare.disableLiveInput).toHaveBeenCalledWith(INPUT, { streamId: STREAM, matchId: MATCH, requireSignedURLs: true });
    expect(d.store.rows[0]).toMatchObject({ end_reason: 'USER', ended_by: USER });
  });

  it('is idempotent for ended streams', async () => {
    const endedAt = '2026-12-14T09:30:00.000Z';
    const d = deps({ store: fakeStore([streamRow({ status: 'ENDED', ended_at: endedAt, end_reason: 'ALLOWANCE' })]) });
    const handler = createStreamEndHandler(d);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await read(await handler(request()))).toMatchObject({ status: 200, body: { stream: { status: 'ENDED', endedAt, endReason: 'ALLOWANCE' } } });
    }
    expect(d.cloudflare.disableLiveInput).not.toHaveBeenCalled();
    expect(d.store.updateStream).not.toHaveBeenCalled();
  });

  it('keeps the stream active when Cloudflare cannot disable the input', async () => {
    const d = deps({ store: fakeStore([streamRow({ status: 'LIVE' })]) });
    d.cloudflare.disableLiveInput.mockRejectedValueOnce(new ProviderError(0));
    expect(await read(await createStreamEndHandler(d)(request()))).toMatchObject({ status: 502, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(d.store.rows[0].status).toBe('LIVE');
  });

  it('ends a stream whose input was never provisioned without calling Cloudflare', async () => {
    const d = deps({ store: fakeStore([streamRow({ provider_input_id: null, playback_url: null })]) });
    expect(await read(await createStreamEndHandler(d)(request()))).toMatchObject({ status: 200, body: { stream: { status: 'ENDED' } } });
    expect(d.cloudflare.disableLiveInput).not.toHaveBeenCalled();
  });

  it('returns PROVIDER_UNAVAILABLE when secrets are missing', async () => {
    expect(await read(await createStreamEndHandler(deps({ cloudflare: null }))(request()))).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
  });

  it('returns a FAILED stream unchanged with 200', async () => {
    const d = deps({ store: fakeStore([streamRow({ status: 'FAILED', ended_at: NOW.toISOString(), end_reason: 'PROVIDER', provider_input_id: null })]) });
    expect(await read(await createStreamEndHandler(d)(request()))).toMatchObject({ status: 200, body: { stream: { status: 'FAILED', endReason: 'PROVIDER' } } });
    expect(d.store.updateStream).not.toHaveBeenCalled();
  });
});
