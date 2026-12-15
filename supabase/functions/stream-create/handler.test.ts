import { describe, expect, it } from 'vitest';

import {
  BILLING_OWNER, FRIENDLY_SPORT_MATCH, MATCH, NOW, SPORT_BILLING_OWNER, SPORT_MATCH, STREAM_KEY, USER, deps, fakeAuth, fakeCloudflare, fakeStore, post, read,
  sportStreamRow, streamRow, usageRow,
} from '../_shared/streaming/testing';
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
    expect(d.cloudflare.createLiveInput).toHaveBeenCalledWith(expect.objectContaining({ requireSignedURLs: false }));
    expect(result.body.usage).toEqual({ allowanceMinutes: 600, usedMinutes: 100, remainingMinutes: 500, periodEndsAt: '2027-01-01T00:00:00.000Z' });
    expect(d.store.getUsage).toHaveBeenCalledWith(BILLING_OWNER);
  });

  it('refuses to restart a stream taken down by an admin until the takedown is cleared', async () => {
    const ended = streamRow({ status: 'ENDED', end_reason: 'ADMIN' });
    const d = deps({ store: fakeStore([ended]) });
    const handler = createStreamCreateHandler(d);
    expect(await read(await handler(request()))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();

    ended.moderation_cleared_at = NOW.toISOString();
    expect((await handler(request())).status).toBe(200);
    expect(d.cloudflare.createLiveInput).toHaveBeenCalledTimes(1);
  });

  it('returns forbidden when a takedown wins the database race', async () => {
    const store = fakeStore([streamRow({ status: 'ENDED', end_reason: 'ADMIN' })]);
    store.isModerationBlocked.mockResolvedValueOnce(false);
    const d = deps({ store });
    expect(await read(await createStreamCreateHandler(d)(request()))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();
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
    expect(d.store.rows[0]).toMatchObject({ status: 'FAILED', ended_at: expect.any(String), end_reason: 'PROVIDER' });
    expect(d.log).toHaveBeenCalledWith('stream-create.failed', { kind: 'provider', status: 500 });
  });

  it('redacts unexpected backend errors', async () => {
    const d = deps();
    d.store.getMatch.mockRejectedValueOnce(new Error('connection string postgres://secret'));
    const result = await read(await createStreamCreateHandler(d)(request()));
    expect(result).toMatchObject({ status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } });
    expect(JSON.stringify(result.body) + JSON.stringify(d.log.mock.calls)).not.toContain('secret');
  });

  it('requires signed URLs on the live input of non-public streams', async () => {
    for (const visibility of ['TOURNAMENT', 'FOLLOWERS']) {
      const d = deps();
      await createStreamCreateHandler(d)(request({ matchId: MATCH, visibility }));
      expect(d.cloudflare.createLiveInput).toHaveBeenCalledWith(expect.objectContaining({ requireSignedURLs: true }));
    }
  });

  it('returns usage with an existing active stream, without spend checks', async () => {
    const d = deps({ store: fakeStore([streamRow({ status: 'LIVE' })]) });
    d.store.getUsage.mockResolvedValue(usageRow(700));
    const result = await read(await createStreamCreateHandler(d)(request()));
    expect(result).toMatchObject({ status: 200, body: { stream: { status: 'LIVE' }, usage: { remainingMinutes: 0, usedMinutes: 700 } } });
    expect(d.store.countCreatedSince).not.toHaveBeenCalled();
  });

  it('rate limits a user who created too many streams in the last hour', async () => {
    const recent = Array.from({ length: 10 }, (_, n) => streamRow({
      id: `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`,
      match_id: `00000000-0000-4000-8000-00000000f0${String(n).padStart(2, '0')}`,
      status: 'ENDED', ended_at: NOW.toISOString(), created_by: USER, created_at: new Date(NOW.getTime() - 30 * 60_000).toISOString(),
    }));
    const d = deps({ store: fakeStore(recent) });
    expect(await read(await createStreamCreateHandler(d)(request()))).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
    expect(d.store.countCreatedSince).toHaveBeenCalledWith(USER, new Date(NOW.getTime() - 3_600_000).toISOString());
    expect(d.store.insertStream).not.toHaveBeenCalled();
    recent.pop();
    expect((await createStreamCreateHandler(deps({ store: fakeStore(recent) }))(request())).status).toBe(200);
  });

  it('refuses a new stream when the paying account has no minutes left, with the usage', async () => {
    const d = deps();
    d.store.getUsage.mockResolvedValue(usageRow(600));
    const result = await read(await createStreamCreateHandler(d)(request()));
    expect(result).toEqual({ status: 429, body: {
      error: expect.any(String), code: 'MINUTES_BUDGET_EXCEEDED',
      usage: { allowanceMinutes: 600, usedMinutes: 600, remainingMinutes: 0, periodEndsAt: '2027-01-01T00:00:00.000Z' },
    } });
    expect(d.store.insertStream).not.toHaveBeenCalled();
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();
  });

  it('refuses clearly when the match has no owner to bill', async () => {
    const d = deps();
    d.store.getBillingOwner.mockResolvedValue(null);
    const res = await read(await createStreamCreateHandler(d)(request()));
    expect(res).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(JSON.stringify(res.body)).toContain('no owner');
    expect(d.store.insertStream).not.toHaveBeenCalled();
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();
  });
});

describe('stream-create for racquet sports', () => {
  const sportRequest = (body: Record<string, unknown> = {}) =>
    post({ matchId: SPORT_MATCH, visibility: 'PUBLIC', sport: 'BADMINTON', ...body });

  it('treats a request without sport exactly as cricket (older apps)', async () => {
    const d = deps();
    const result = await read(await createStreamCreateHandler(d)(request({ matchId: MATCH, visibility: 'FOLLOWERS' })));
    expect(result).toMatchObject({ status: 200, body: { stream: { matchId: MATCH, sport: 'CRICKET', visibility: 'FOLLOWERS' } } });
    expect(d.auth.canStream).toHaveBeenCalledWith('user-jwt', MATCH, 'CRICKET');
    expect(d.store.getMatch).toHaveBeenCalledWith(MATCH);
    expect(d.store.getSportMatch).not.toHaveBeenCalled();
    expect(d.store.getBillingOwner).toHaveBeenCalledWith(MATCH, 'CRICKET');
    const inserted = d.store.insertStream.mock.calls[0][0];
    expect(inserted).toEqual({ match_id: MATCH, sport: 'CRICKET', created_by: USER, provider: 'CLOUDFLARE', status: 'CREATED', visibility: 'FOLLOWERS' });
    expect(d.cloudflare.createLiveInput).toHaveBeenCalledWith({ streamId: expect.any(String), matchId: MATCH, requireSignedURLs: true });
  });

  it('accepts an explicit CRICKET sport', async () => {
    const result = await read(await createStreamCreateHandler(deps())(request({ matchId: MATCH, visibility: 'PUBLIC', sport: 'CRICKET' })));
    expect(result).toMatchObject({ status: 200, body: { stream: { matchId: MATCH, sport: 'CRICKET' } } });
  });

  it('refuses sports that cannot go live yet with SPORT_NOT_AVAILABLE', async () => {
    for (const sport of ['TENNIS', 'TABLE_TENNIS', 'PICKLEBALL', 'PADEL', 'FOOTBALL', 'badminton']) {
      const d = deps();
      expect(await read(await createStreamCreateHandler(d)(sportRequest({ sport })))).toMatchObject({ status: 400, body: { code: 'SPORT_NOT_AVAILABLE' } });
      expect(d.auth.canStream).not.toHaveBeenCalled();
    }
    for (const sport of [null, 7, ['BADMINTON']]) {
      expect(await read(await createStreamCreateHandler(deps())(sportRequest({ sport })))).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
    }
  });

  it('creates a badminton stream linked to the sport match, billed to its owner', async () => {
    const d = deps();
    const result = await read(await createStreamCreateHandler(d)(sportRequest()));
    expect(result).toMatchObject({ status: 200, body: { stream: { matchId: SPORT_MATCH, sport: 'BADMINTON', status: 'CREATED', visibility: 'PUBLIC' } } });
    expect(d.auth.canStream).toHaveBeenCalledWith('user-jwt', SPORT_MATCH, 'BADMINTON');
    expect(d.store.getSportMatch).toHaveBeenCalledWith(SPORT_MATCH);
    expect(d.store.getMatch).not.toHaveBeenCalled();
    expect(d.store.findActiveStream).toHaveBeenCalledWith(SPORT_MATCH, 'BADMINTON');
    expect(d.store.isModerationBlocked).toHaveBeenCalledWith(SPORT_MATCH, 'BADMINTON');
    expect(d.store.getBillingOwner).toHaveBeenCalledWith(SPORT_MATCH, 'BADMINTON');
    expect(d.store.getUsage).toHaveBeenCalledWith(SPORT_BILLING_OWNER);
    expect(d.store.insertStream).toHaveBeenCalledWith({
      sport_scoring_match_id: SPORT_MATCH, sport: 'BADMINTON', created_by: USER, provider: 'CLOUDFLARE', status: 'CREATED', visibility: 'PUBLIC',
    });
    expect(d.cloudflare.createLiveInput).toHaveBeenCalledWith({ streamId: expect.any(String), matchId: SPORT_MATCH, sport: 'BADMINTON', requireSignedURLs: false });
    const text = JSON.stringify(result.body);
    expect(text).not.toContain(STREAM_KEY);
    expect(text).not.toMatch(/rtmps|streamKey|provider_input_id|sport_scoring_match_id|created_by/i);
  });

  it('forbids users who cannot stream the sport match before looking it up', async () => {
    const d = deps({ auth: fakeAuth({ allowed: false }) });
    expect(await read(await createStreamCreateHandler(d)(sportRequest()))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(d.store.getSportMatch).not.toHaveBeenCalled();
    expect(d.store.insertStream).not.toHaveBeenCalled();
  });

  it('refuses FOLLOWERS for racquet sports', async () => {
    const d = deps();
    const result = await read(await createStreamCreateHandler(d)(sportRequest({ visibility: 'FOLLOWERS' })));
    expect(result).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST', error: expect.stringMatching(/followers/i) } });
    expect(d.store.insertStream).not.toHaveBeenCalled();
  });

  it('refuses PUBLIC for a friendly but streams it to its players', async () => {
    const d = deps();
    const handler = createStreamCreateHandler(d);
    const refused = await read(await handler(sportRequest({ matchId: FRIENDLY_SPORT_MATCH, visibility: 'PUBLIC' })));
    expect(refused).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST', error: expect.stringMatching(/friendly/i) } });
    expect(d.store.insertStream).not.toHaveBeenCalled();
    const allowed = await read(await handler(sportRequest({ matchId: FRIENDLY_SPORT_MATCH, visibility: 'TOURNAMENT' })));
    expect(allowed).toMatchObject({ status: 200, body: { stream: { matchId: FRIENDLY_SPORT_MATCH, sport: 'BADMINTON', visibility: 'TOURNAMENT' } } });
  });

  it('refuses missing, other-sport and finished sport matches', async () => {
    const missing = deps({ store: fakeStore([], {}, {}) });
    expect(await read(await createStreamCreateHandler(missing)(sportRequest()))).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } });
    const tennis = deps({ store: fakeStore([], {}, { [SPORT_MATCH]: { status: 'LIVE', sport: 'TENNIS', friendly: false } }) });
    expect(await read(await createStreamCreateHandler(tennis)(sportRequest()))).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
    expect(tennis.store.insertStream).not.toHaveBeenCalled();
    for (const status of ['COMPLETED', 'ABANDONED']) {
      const finished = deps({ store: fakeStore([], {}, { [SPORT_MATCH]: { status, sport: 'BADMINTON', friendly: false } }) });
      expect(await read(await createStreamCreateHandler(finished)(sportRequest()))).toMatchObject({ status: 400, body: { code: 'INVALID_REQUEST' } });
      expect(finished.store.insertStream).not.toHaveBeenCalled();
    }
  });

  it('does not mix up a cricket match and a sport match with the same id', async () => {
    const cricketStream = streamRow({ status: 'LIVE', match_id: SPORT_MATCH });
    const d = deps({ store: fakeStore([cricketStream], { [SPORT_MATCH]: 'IN_PROGRESS' }) });
    const result = await read(await createStreamCreateHandler(d)(sportRequest()));
    expect(result.status).toBe(200);
    expect((result.body.stream as { id: string }).id).not.toBe(cricketStream.id);
    expect(d.store.insertStream).toHaveBeenCalledTimes(1);
  });

  it('is idempotent per sport match and uses the row billing owner', async () => {
    const existing = sportStreamRow({ status: 'LIVE', visibility: 'TOURNAMENT' });
    const d = deps({ store: fakeStore([existing]) });
    const result = await read(await createStreamCreateHandler(d)(sportRequest()));
    expect(result).toMatchObject({ status: 200, body: { stream: { id: existing.id, matchId: SPORT_MATCH, sport: 'BADMINTON', visibility: 'TOURNAMENT' } } });
    expect(d.store.insertStream).not.toHaveBeenCalled();
    expect(d.store.getUsage).toHaveBeenCalledWith(SPORT_BILLING_OWNER);
  });

  it('looks up the sport billing owner for an active row without one', async () => {
    const existing = sportStreamRow({ status: 'LIVE', billing_owner_id: null });
    const d = deps({ store: fakeStore([existing]) });
    expect((await createStreamCreateHandler(d)(sportRequest())).status).toBe(200);
    expect(d.store.getBillingOwner).toHaveBeenCalledWith(SPORT_MATCH, 'BADMINTON');
  });

  it('refuses after an admin takedown of the sport match until cleared', async () => {
    const d = deps({ store: fakeStore([sportStreamRow({ status: 'ENDED', end_reason: 'ADMIN' })]) });
    expect(await read(await createStreamCreateHandler(d)(sportRequest()))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(d.cloudflare.createLiveInput).not.toHaveBeenCalled();
  });

  it('keeps the no-owner refusal for sport matches', async () => {
    const d = deps();
    d.store.getBillingOwner.mockResolvedValue(null);
    const result = await read(await createStreamCreateHandler(d)(sportRequest()));
    expect(result).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect(JSON.stringify(result.body)).toContain('no owner');
  });
});
