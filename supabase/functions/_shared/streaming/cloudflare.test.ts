import { describe, expect, it, vi } from 'vitest';

import {
  STREAMING_SPORTS as CONTRACT_STREAMING_SPORTS, STREAM_FUNCTIONS, STREAM_LIMITS as CONTRACT_LIMITS, requiresSignedPlayback as contractRequiresSigned,
  streamSportFromSportId, type StreamVisibility,
} from '../../../../lib/streaming/contract';
import { ProviderError, createCloudflareStream, readCloudflareConfig } from './cloudflare.mjs';
import {
  STREAMING_SPORTS, STREAM_END_REASONS, STREAM_LIMITS, STREAM_ROW_COLUMNS, STREAM_SPORTS, STREAM_VISIBILITIES, SWEEP_BATCH_SIZE, SWEEP_CONCURRENCY,
  SWEEP_CREATED_SECONDS, SWEEP_RECONNECTING_SECONDS, matchColumnFor, requiresSignedPlayback,
} from './constants.mjs';
import { budgetExceeded, inputIds, isPastGrace, toMatchStream, toUsage } from './http.mjs';
import { SPORT_MATCH, sportStreamRow, streamRow } from './testing';

const INPUT = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
const ids = { streamId: 's-1', matchId: 'm-1' };

function client(result: unknown, status = 200) {
  const fetcher = vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () =>
    new Response(result === undefined ? null : JSON.stringify(result), { status }));
  return { fetcher, stream: createCloudflareStream({ accountId: 'acct', apiToken: 'cf-token', customerCode: 'code1', fetcher }) };
}

describe('Cloudflare Stream adapter', () => {
  it('reads secrets and treats any missing one as unavailable', () => {
    const env = { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_STREAM_API_TOKEN: 't', CLOUDFLARE_STREAM_CUSTOMER_CODE: 'customer-code1' };
    expect(readCloudflareConfig((name: string) => env[name as keyof typeof env])).toEqual({ accountId: 'acct', apiToken: 't', customerCode: 'code1' });
    for (const key of Object.keys(env)) {
      expect(readCloudflareConfig((name: string) => (name === key ? undefined : env[name as keyof typeof env]))).toBeNull();
    }
    expect(readCloudflareConfig((name: string) => (name === 'CLOUDFLARE_STREAM_CUSTOMER_CODE' ? 'bad/code' : env[name as keyof typeof env]))).toBeNull();
  });

  it('creates a recorded, low-latency live input', async () => {
    const { fetcher, stream } = client({ success: true, result: { uid: INPUT, rtmps: { url: 'rtmps://x', streamKey: 'k' } } });
    expect(await stream.createLiveInput(ids)).toEqual({ uid: INPUT });
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acct/stream/live_inputs');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer cf-token' } });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      recording: { mode: 'automatic', timeoutSeconds: 60, requireSignedURLs: true }, preferLowLatency: true, enabled: true, deleteRecordingAfterDays: 30,
      meta: { sportstageStreamId: 's-1', sportstageMatchId: 'm-1' },
    });
    expect(stream.playbackUrl(INPUT)).toBe(`https://customer-code1.cloudflarestream.com/${INPUT}/manifest/video.m3u8`);
  });

  it('returns RTMPS ingest details and validates them', async () => {
    const ok = client({ success: true, result: { uid: INPUT, rtmps: { url: 'rtmps://live.cloudflare.com:443/live/', streamKey: 'key' } } });
    expect(await ok.stream.getIngest(INPUT)).toEqual({ rtmpsUrl: 'rtmps://live.cloudflare.com:443/live/', streamKey: 'key' });
    expect(ok.fetcher.mock.calls[0][0]).toBe(`https://api.cloudflare.com/client/v4/accounts/acct/stream/live_inputs/${INPUT}`);
    const missing = client({ success: true, result: { uid: INPUT } });
    await expect(missing.stream.getIngest(INPUT)).rejects.toBeInstanceOf(ProviderError);
    await expect(ok.stream.getIngest('../../evil')).rejects.toBeInstanceOf(ProviderError);
  });

  it('disables a live input while keeping its recording settings', async () => {
    const { fetcher, stream } = client({ success: true, result: { uid: INPUT } });
    await stream.disableLiveInput(INPUT, ids);
    expect(fetcher.mock.calls[0][1]?.method).toBe('PUT');
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({ enabled: false, recording: { mode: 'automatic', requireSignedURLs: true } });
  });

  it('requires signed URLs for non-public streams only, on create and on every update', async () => {
    const { fetcher, stream } = client({ success: true, result: { uid: INPUT } });
    await stream.createLiveInput(inputIds(streamRow({ visibility: 'PUBLIC' })));
    await stream.disableLiveInput(INPUT, inputIds(streamRow({ visibility: 'PUBLIC' })));
    await stream.createLiveInput(inputIds(streamRow({ visibility: 'FOLLOWERS' })));
    await stream.disableLiveInput(INPUT, inputIds(streamRow({ visibility: 'TOURNAMENT' })));
    const flags = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).recording.requireSignedURLs);
    expect(flags).toEqual([false, false, true, true]);
  });

  it('maps HTTP, API and network failures to ProviderError without the response body', async () => {
    const denied = client({ success: false, errors: [{ message: 'secret detail' }] }, 403);
    const error = await denied.stream.createLiveInput(ids).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect(String((error as Error).message)).not.toContain('secret detail');
    await expect(client({ success: false }).stream.createLiveInput(ids)).rejects.toBeInstanceOf(ProviderError);
    const offline = createCloudflareStream({ accountId: 'a', apiToken: 't', customerCode: 'c', fetcher: async () => { throw new Error('offline'); } });
    await expect(offline.createLiveInput(ids)).rejects.toMatchObject({ status: 0 });
    await expect(client(undefined, 200).stream.deleteLiveInput(INPUT)).resolves.toBeUndefined();
  });
});

describe('backend constants', () => {
  it('match the shared contract', () => {
    expect(STREAM_LIMITS).toEqual(CONTRACT_LIMITS);
    // The migration's request_stream_sweep pre-check uses 3 min / 15 min.
    expect([SWEEP_RECONNECTING_SECONDS, SWEEP_CREATED_SECONDS]).toEqual([180, 900]);
    expect(STREAM_FUNCTIONS).toEqual({
      create: 'stream-create', credentials: 'stream-credentials', end: 'stream-end', webhook: 'stream-webhook',
      playback: 'stream-playback', adminEnd: 'stream-admin-end',
      youtubeConnect: 'youtube-connect', youtubeCallback: 'youtube-oauth-callback',
    });
    for (const visibility of STREAM_VISIBILITIES as readonly StreamVisibility[]) expect(requiresSignedPlayback(visibility)).toBe(contractRequiresSigned(visibility));
    expect(STREAM_END_REASONS).toEqual(['USER', 'ADMIN', 'ALLOWANCE', 'EXPIRED', 'PROVIDER']);
    expect([SWEEP_BATCH_SIZE, SWEEP_CONCURRENCY]).toEqual([100, 5]);
  });

  it('map rows to the client shape without server-only columns', () => {
    expect(STREAM_ROW_COLUMNS).toContain('provider_input_id');
    const mapped = toMatchStream(streamRow({ replay_url: null, started_at: null }));
    expect(Object.keys(mapped).sort()).toEqual(['createdAt', 'endReason', 'endedAt', 'id', 'matchId', 'playbackUrl', 'replayUrl', 'sport', 'startedAt', 'status', 'visibility']);
    const ended = toMatchStream(streamRow({ status: 'ENDED', end_reason: 'ADMIN', end_note: 'secret note', last_error_code: 'ERR_X', billing_owner_id: 'owner-x' }));
    expect(ended.endReason).toBe('ADMIN');
    expect(JSON.stringify(ended)).not.toMatch(/provider|created_by|recording_id|secret note|ERR_X|owner-x/);
  });

  it('map usage and the budget error body', async () => {
    const usage = toUsage({ allowance_minutes: 600, used_minutes: 606, remaining_minutes: 0, period_ends_at: '2027-01-01T00:00:00+00:00' });
    expect(usage).toEqual({ allowanceMinutes: 600, usedMinutes: 606, remainingMinutes: 0, periodEndsAt: '2027-01-01T00:00:00.000Z' });
    expect(isPastGrace(usage)).toBe(true);
    expect(isPastGrace({ ...usage, usedMinutes: 605 })).toBe(false);
    const response = budgetExceeded(usage);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: expect.any(String), code: 'MINUTES_BUDGET_EXCEEDED', usage });
  });
});

describe('racquet sports', () => {
  it('mirror the contract sports', () => {
    expect(STREAMING_SPORTS).toEqual(CONTRACT_STREAMING_SPORTS);
    for (const sport of STREAM_SPORTS) expect(streamSportFromSportId(sport.toLowerCase().replace(/_/g, '-'))).toBe(sport);
    expect(STREAM_SPORTS).toHaveLength(6);
    expect(matchColumnFor('CRICKET')).toBe('match_id');
    expect(matchColumnFor('BADMINTON')).toBe('sport_scoring_match_id');
    expect(STREAM_ROW_COLUMNS).toContain('sport_scoring_match_id');
  });

  it('map a sport row with the sport match as matchId', () => {
    const mapped = toMatchStream(sportStreamRow());
    expect(mapped).toMatchObject({ matchId: SPORT_MATCH, sport: 'BADMINTON' });
    expect(JSON.stringify(mapped)).not.toContain('sport_scoring_match_id');
    expect(inputIds(sportStreamRow({ visibility: 'PUBLIC' }))).toEqual({ streamId: sportStreamRow().id, matchId: SPORT_MATCH, sport: 'BADMINTON', requireSignedURLs: false });
    // Cricket ids keep their exact shape.
    expect(inputIds(streamRow({ visibility: 'PUBLIC' }))).toEqual({ streamId: streamRow().id, matchId: streamRow().match_id, requireSignedURLs: false });
  });

  it('name racquet live inputs by sport and keep the cricket name', async () => {
    const { fetcher, stream } = client({ success: true, result: { uid: INPUT } });
    await stream.createLiveInput({ streamId: 's-1', matchId: 'm-2', sport: 'BADMINTON' });
    await stream.createLiveInput({ streamId: 's-1', matchId: 'm-1' });
    await stream.disableLiveInput(INPUT, { streamId: 's-1', matchId: 'm-2', sport: 'BADMINTON' });
    const metas = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).meta);
    expect(metas).toEqual([
      { name: 'sportstage-badminton-match-m-2', sportstageStreamId: 's-1', sportstageMatchId: 'm-2', sportstageSport: 'BADMINTON' },
      { name: 'sportstage-match-m-1', sportstageStreamId: 's-1', sportstageMatchId: 'm-1' },
      { name: 'sportstage-badminton-match-m-2', sportstageStreamId: 's-1', sportstageMatchId: 'm-2', sportstageSport: 'BADMINTON' },
    ]);
  });
});
