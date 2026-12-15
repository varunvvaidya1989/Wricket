import { describe, expect, it } from 'vitest';

import { ProviderError } from '../_shared/streaming/cloudflare.mjs';
import {
  BILLING_OWNER, INPUT, NOW, SPORT_BILLING_OWNER, SPORT_MATCH, STREAM, STREAM_KEY, deps, fakeAuth, fakeStore, post, read, sportStreamRow, streamRow, usageRow,
} from '../_shared/streaming/testing';
import { createStreamCredentialsHandler } from './handler.mjs';

const request = (body: unknown = { streamId: STREAM }, token: string | null = 'user-jwt') => post(body, { token });

describe('stream-credentials', () => {
  it('requires authentication before touching the provider', async () => {
    const d = deps({ store: fakeStore([streamRow()]) });
    expect(await read(await createStreamCredentialsHandler(d)(request(undefined, null)))).toMatchObject({ status: 401, body: { code: 'UNAUTHENTICATED' } });
    expect(d.cloudflare.getIngest).not.toHaveBeenCalled();
  });

  it('returns PROVIDER_UNAVAILABLE when Cloudflare secrets are missing', async () => {
    const result = await read(await createStreamCredentialsHandler(deps({ cloudflare: null }))(request()));
    expect(result).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
  });

  it('validates the id and reports unknown streams', async () => {
    const handler = createStreamCredentialsHandler(deps({ store: fakeStore([]) }));
    expect(await read(await handler(request({ streamId: 'nope' })))).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
    expect(await read(await handler(request()))).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
  });

  it('forbids users who cannot stream the match', async () => {
    const d = deps({ store: fakeStore([streamRow()]), auth: fakeAuth({ allowed: false }) });
    expect(await read(await createStreamCredentialsHandler(d)(request()))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(d.cloudflare.getIngest).not.toHaveBeenCalled();
  });

  it('returns RTMPS details with a short expiry and does not log them', async () => {
    const d = deps({ store: fakeStore([streamRow({ status: 'LIVE' })]) });
    const response = await createStreamCredentialsHandler(d)(request());
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = await read(response);
    expect(result).toEqual({
      status: 200,
      body: { rtmpsUrl: 'rtmps://live.cloudflare.com:443/live/', streamKey: STREAM_KEY, expiresAt: new Date(NOW.getTime() + 300_000).toISOString() },
    });
    expect(d.cloudflare.getIngest).toHaveBeenCalledWith(INPUT);
    expect(d.store.updateStream).not.toHaveBeenCalled();
    expect(JSON.stringify(d.log.mock.calls)).not.toContain(STREAM_KEY);
  });

  it('refuses ended streams and streams past the maximum length', async () => {
    for (const row of [streamRow({ status: 'ENDED', ended_at: NOW.toISOString() }), streamRow({ status: 'FAILED', ended_at: NOW.toISOString() }),
      streamRow({ status: 'LIVE', started_at: new Date(NOW.getTime() - 361 * 60_000).toISOString() })]) {
      const d = deps({ store: fakeStore([row]) });
      expect(await read(await createStreamCredentialsHandler(d)(request()))).toMatchObject({ status: 409, body: { code: 'ALREADY_ENDED' } });
      expect(d.cloudflare.getIngest).not.toHaveBeenCalled();
    }
  });

  it('asks the phone to retry while the input is still being provisioned', async () => {
    const d = deps({ store: fakeStore([streamRow({ provider_input_id: null, playback_url: null })]) });
    expect(await read(await createStreamCredentialsHandler(d)(request()))).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
  });

  it('maps provider failures to 502 without leaking details', async () => {
    const d = deps({ store: fakeStore([streamRow()]) });
    d.cloudflare.getIngest.mockRejectedValueOnce(new ProviderError(403));
    expect(await read(await createStreamCredentialsHandler(d)(request()))).toMatchObject({ status: 502, body: { code: 'PROVIDER_UNAVAILABLE' } });
  });

  it('refuses credentials past the allowance plus grace, with the usage', async () => {
    const d = deps({ store: fakeStore([streamRow({ status: 'LIVE' })]) });
    d.store.getUsage.mockResolvedValue(usageRow(606));
    const result = await read(await createStreamCredentialsHandler(d)(request()));
    expect(result).toEqual({ status: 429, body: {
      error: expect.any(String), code: 'MINUTES_BUDGET_EXCEEDED',
      usage: { allowanceMinutes: 600, usedMinutes: 606, remainingMinutes: 0, periodEndsAt: '2027-01-01T00:00:00.000Z' },
    } });
    expect(d.store.getUsage).toHaveBeenCalledWith(BILLING_OWNER);
    expect(d.cloudflare.getIngest).not.toHaveBeenCalled();
  });

  it('still hands out credentials within the grace period', async () => {
    const d = deps({ store: fakeStore([streamRow({ status: 'RECONNECTING' })]) });
    d.store.getUsage.mockResolvedValue(usageRow(605));
    expect((await read(await createStreamCredentialsHandler(d)(request()))).status).toBe(200);
    expect(d.cloudflare.getIngest).toHaveBeenCalledWith(INPUT);
  });

  it('skips the allowance check when the stream has no billing account', async () => {
    const d = deps({ store: fakeStore([streamRow({ billing_owner_id: null })]) });
    expect((await createStreamCredentialsHandler(d)(request())).status).toBe(200);
    expect(d.store.getUsage).not.toHaveBeenCalled();
  });
});

describe('stream-credentials for racquet sports', () => {
  it('authorises with the sport match and checks the sport billing owner', async () => {
    const d = deps({ store: fakeStore([sportStreamRow({ status: 'LIVE' })]) });
    const result = await read(await createStreamCredentialsHandler(d)(request()));
    expect(result).toMatchObject({ status: 200, body: { streamKey: STREAM_KEY } });
    expect(d.auth.canStream).toHaveBeenCalledWith('user-jwt', SPORT_MATCH, 'BADMINTON');
    expect(d.store.getUsage).toHaveBeenCalledWith(SPORT_BILLING_OWNER);
  });

  it('forbids users who cannot stream the sport match', async () => {
    const d = deps({ store: fakeStore([sportStreamRow({ status: 'LIVE' })]), auth: fakeAuth({ allowed: false }) });
    expect(await read(await createStreamCredentialsHandler(d)(request()))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(d.cloudflare.getIngest).not.toHaveBeenCalled();
  });
});
