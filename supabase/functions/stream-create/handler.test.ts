import { describe, expect, it } from 'vitest';

import { MATCH, STREAM_KEY, deps, fakeAuth, fakeCloudflare, fakeStore, post, read, streamRow } from '../_shared/streaming/testing';
import { createStreamCreateHandler } from './handler.mjs';

const request = (body: unknown = { matchId: MATCH, visibility: 'TOURNAMENT' }, options?: Parameters<typeof post>[1]) => post(body, options);

describe('stream-create', () => {
  it('requires a bearer token and a valid session', async () => {
    const d = deps();
    const handler = createStreamCreateHandler(d);
    expect(await read(await handler(request(undefined, { token: null })))).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect(await read(await handler(request(undefined, { token: 'expired' })))).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect(d.auth.canStream).not.toHaveBeenCalled();
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();
  });

  it('answers CORS preflight and rejects other methods', async () => {
    const handler = createStreamCreateHandler(deps());
    const preflight = await handler(new Request('https://example.test', { method: 'OPTIONS' }));
    expect(preflight.status).toBe(200);
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization');
    expect((await handler(request(undefined, { method: 'GET' }))).status).toBe(405);
  });

  it('returns PROVIDER_UNAVAILABLE when secrets are missing', async () => {
    for (const missing of [deps({ cloudflare: null }), deps({ store: null }), deps({ auth: null })]) {
      const result = await read(await createStreamCreateHandler(missing)(request()));
      expect(result).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    }
  });

  it('validates the request body', async () => {
    const handler = createStreamCreateHandler(deps());
    for (const body of ['not json', [], { matchId: 'x', visibility: 'PUBLIC' }, { matchId: MATCH, visibility: 'EVERYONE' }]) {
      expect(await read(await handler(request(body)))).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
    }
    expect((await handler(request({ matchId: MATCH, visibility: 'PUBLIC', pad: 'x'.repeat(5000) }))).status).toBe(413);
  });

  it('forbids users who cannot stream the match', async () => {
    const d = deps({ auth: fakeAuth({ allowed: false }) });
    expect(await read(await createStreamCreateHandler(d)(request()))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(d.store.insertStream).not.toHaveBeenCalled();
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();
  });

  it('rejects missing and finished matches', async () => {
    expect(await read(await createStreamCreateHandler(deps({ store: fakeStore([], {}) }))(request())))
      .toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    expect(await read(await createStreamCreateHandler(deps({ store: fakeStore([], { [MATCH]: 'COMPLETED' }) }))(request())))
      .toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
  });

  it('creates a live input and returns the stream without ingest credentials', async () => {
    const d = deps();
    const result = await read(await createStreamCreateHandler(d)(request({ matchId: MATCH, visibility: 'PUBLIC' })));
    expect(result.status).toBe(200);
    expect(result.body.stream).toMatchObject({
      matchId: MATCH, sport: 'CRICKET', status: 'CREATED', visibility: 'PUBLIC',
      playbackUrl: expect.stringMatching(/^https:\/\/customer-code1\.cloudflarestream\.com\/[0-9a-f]{32}\/manifest\/video\.m3u8$/),
    });
    const text = JSON.stringify(result.body);
    expect(text).not.toContain(STREAM_KEY);
    expect(text).not.toMatch(/rtmps|streamKey|provider_input_id|created_by/i);
    expect(d.cloudflare.getIngest).not.toHaveBeenCalled();
    expect(d.store.insertStream).toHaveBeenCalledWith(expect.objectContaining({ created_by: expect.any(String), provider: 'CLOUDFLARE', status: 'CREATED' }));
    expect(d.cloudflare.createLiveInput).toHaveBeenCalledTimes(1);
  });

  it('is idempotent: returns the active stream without a new live input', async () => {
    const existing = streamRow({ status: 'LIVE', visibility: 'PUBLIC' });
    const d = deps({ store: fakeStore([existing]) });
    const result = await read(await createStreamCreateHandler(d)(request({ matchId: MATCH, visibility: 'TOURNAMENT' })));
    expect(result).toMatchObject({ status: 200, body: { stream: { id: existing.id, status: 'LIVE', visibility: 'PUBLIC' } } });
    expect(d.store.insertStream).not.toHaveBeenCalled();
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();
  });

  it('returns the winner when a concurrent request inserted first', async () => {
    const store = fakeStore();
    const winner = streamRow({ status: 'CREATED' });
    store.findActiveStream.mockResolvedValueOnce(null);
    store.rows.push(winner);
    const d = deps({ store });
    const result = await read(await createStreamCreateHandler(d)(request()));
    expect(result).toMatchObject({ status: 200, body: { stream: { id: winner.id } } });
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();
  });

  it('deletes its own live input when it loses the provisioning race', async () => {
    const pending = streamRow({ provider_input_id: null, playback_url: null });
    const store = fakeStore([pending]);
    const cloudflare = fakeCloudflare();
    cloudflare.createLiveInput.mockImplementationOnce(async () => {
      pending.provider_input_id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      return { uid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
    });
    const result = await read(await createStreamCreateHandler(deps({ store, cloudflare }))(request()));
    expect(result.status).toBe(200);
    expect(cloudflare.deleteLiveInput).toHaveBeenCalledWith('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    expect(pending.provider_input_id).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  });

  it('marks the stream FAILED and frees the match when Cloudflare fails', async () => {
    const { ProviderError } = await import('../_shared/streaming/cloudflare.mjs');
    const d = deps();
    d.cloudflare.createLiveInput.mockRejectedValueOnce(new ProviderError(500));
    const result = await read(await createStreamCreateHandler(d)(request()));
    expect(result).toMatchObject({ status: 502, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(d.store.rows[0]).toMatchObject({ status: 'FAILED', ended_at: expect.any(String) });
    expect(d.log).toHaveBeenCalledWith('stream-create.failed', { kind: 'provider', status: 500 });
  });

  it('redacts unexpected backend errors', async () => {
    const d = deps();
    d.store.getMatch.mockRejectedValueOnce(new Error('connection string postgres://secret'));
    const result = await read(await createStreamCreateHandler(d)(request()));
    expect(result).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(JSON.stringify(result.body) + JSON.stringify(d.log.mock.calls)).not.toContain('secret');
  });
});
