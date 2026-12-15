import { describe, expect, it } from 'vitest';

import { ProviderError } from '../_shared/streaming/cloudflare.mjs';
import { INPUT, MATCH, NOW, STREAM, USER, deps, fakeAuth, fakeStore, post, read, streamRow } from '../_shared/streaming/testing';
import { createStreamAdminEndHandler } from './handler.mjs';

const request = (body: unknown = { streamId: STREAM, reason: 'Inappropriate content reported' }, token: string | null = 'user-jwt') => post(body, { token });
const adminDeps = (rows = [streamRow({ status: 'LIVE', visibility: 'PUBLIC' })]) => deps({ store: fakeStore(rows), auth: fakeAuth({ admin: true }) });

describe('stream-admin-end', () => {
  it('requires a signed-in platform admin', async () => {
    const d = deps({ store: fakeStore([streamRow({ status: 'LIVE' })]) });
    const handler = createStreamAdminEndHandler(d);
    expect(await read(await handler(request(undefined, null)))).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect(await read(await handler(request()))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(d.auth.isPlatformAdmin).toHaveBeenCalledWith('user-jwt');
    expect(d.cloudflare.disableLiveInput).not.toHaveBeenCalled();
    expect(d.store.rows[0].status).toBe('LIVE');
  });

  it('validates the stream id and a 1-500 character reason', async () => {
    const handler = createStreamAdminEndHandler(adminDeps());
    for (const body of [{ streamId: 'x', reason: 'r' }, { streamId: STREAM }, { streamId: STREAM, reason: '   ' }, { streamId: STREAM, reason: 'x'.repeat(501) }]) {
      expect(await read(await handler(request(body)))).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
    }
  });

  it('ends any stream: disables the input, records ADMIN, the reason and the admin server-side', async () => {
    const d = adminDeps();
    const result = await read(await createStreamAdminEndHandler(d)(request()));
    expect(result).toMatchObject({ status: 200, body: { stream: { id: STREAM, status: 'ENDED', endedAt: NOW.toISOString(), endReason: 'ADMIN' } } });
    expect(JSON.stringify(result.body)).not.toContain('Inappropriate');
    expect(d.cloudflare.disableLiveInput).toHaveBeenCalledWith(INPUT, { streamId: STREAM, matchId: MATCH, requireSignedURLs: false });
    expect(d.store.rows[0]).toMatchObject({ end_reason: 'ADMIN', end_note: 'Inappropriate content reported', ended_by: USER });
    expect(d.auth.canStream).not.toHaveBeenCalled();
    expect(d.log).toHaveBeenCalledWith('stream-admin-end.ended', { streamId: STREAM });
  });

  it('is idempotent and returns NOT_FOUND for unknown streams', async () => {
    const d = adminDeps([streamRow({ status: 'ENDED', ended_at: NOW.toISOString(), end_reason: 'USER' })]);
    expect(await read(await createStreamAdminEndHandler(d)(request()))).toMatchObject({ status: 200, body: { stream: { endReason: 'USER' } } });
    expect(d.store.updateStream).not.toHaveBeenCalled();
    expect(await read(await createStreamAdminEndHandler(adminDeps([]))(request()))).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
  });

  it('keeps the stream active when Cloudflare cannot disable the input', async () => {
    const d = adminDeps();
    d.cloudflare.disableLiveInput.mockRejectedValueOnce(new ProviderError(0));
    expect(await read(await createStreamAdminEndHandler(d)(request()))).toMatchObject({ status: 502, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(d.store.rows[0].status).toBe('LIVE');
  });
});
