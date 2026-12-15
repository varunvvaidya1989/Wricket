import type { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ANON, RestClient, broadcastsSince, canJoinTopic, createStage1Db } from './stage1Db';
import { IDS, Scorer, createMatch, playerId, seedTournamentMatches } from './feedFixture';

const harness = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove: () => undefined }) } }));
vi.mock('@/lib/supabase/client', () => ({ getSupabaseClient: () => harness.client }));

import { resetMatchFeedTopicsForTests } from '@/lib/live/matchFeed';
import { matchFeedTopic } from '@/lib/live/matchFeedContract';
import { subscribeLiveMatchFeed, type CloudLiveMatch } from '@/lib/supabase/liveMatchApi';

let db: PGlite;

describe('stage 1 score broadcast from scorer RPC to guest feeds', () => {
  beforeAll(async () => {
    db = await createStage1Db();
    await seedTournamentMatches(db);
    await createMatch(db, IDS.publicMatch, 'PUBLIC', IDS.innings1);
    await createMatch(db, IDS.privateMatch, 'PRIVATE', IDS.innings2);
  }, 180_000);
  afterEach(resetMatchFeedTopicsForTests);
  afterAll(async () => { await db?.close(); });

  it('updates 100 viewers without per-ball reads and recovers a dropped event', async () => {
    const topic = matchFeedTopic(IDS.publicMatch);
    expect(await canJoinTopic(db, ANON, topic)).toBe(true);
    expect(await canJoinTopic(db, ANON, matchFeedTopic(IDS.privateMatch))).toBe(false);
    const scorer = new Scorer(db, IDS.publicMatch, IDS.innings1);
    await scorer.start();
    const ball = (runsBat: number) => scorer.ball({
      runsBat, striker: playerId('A', 1), nonStriker: playerId('A', 2), bowler: playerId('B', 11),
    });
    await ball(1);
    let cursor = (await broadcastsSince(db)).at(-1)!.seq;

    const rest = new RestClient(db, ANON);
    const handlers = new Map<string, (message: { event: string; payload: unknown }) => void>();
    const channel = {
      on(_type: string, filter: { event: string }, callback: (message: { event: string; payload: unknown }) => void) {
        handlers.set(filter.event, callback);
        return channel;
      },
      subscribe(callback: (status: string) => void) { callback('SUBSCRIBED'); },
    };
    const openChannel = vi.fn(() => channel);
    harness.client = {
      from: rest.from.bind(rest),
      realtime: { setAuth: async () => undefined },
      channel: openChannel,
      removeChannel: async () => undefined,
    };
    const scores = Array<CloudLiveMatch | null>(100).fill(null);
    // Viewers share the delivery simulation. Each has its own feed state and database reads.
    const feeds = scores.map((_, index) => subscribeLiveMatchFeed(IDS.publicMatch, {
      onUpdate: match => { scores[index] = match; },
      resyncDebounceMs: 10,
    }));
    const matchReads = () => rest.take().filter(request => request.target === 'matches');

    try {
      await vi.waitFor(() => expect(scores.every(match => match?.score.runs === 1)).toBe(true), { timeout: 5000 });
      expect(openChannel).toHaveBeenCalledExactlyOnceWith(topic, { config: { private: true } });
      expect(matchReads()).toHaveLength(scores.length);

      await ball(4);
      const rows = await broadcastsSince(db, cursor);
      expect(rows.map(row => [row.topic, row.event, row.private])).toEqual([
        [topic, 'event', true], [topic, 'snapshot', true],
      ]);
      cursor = rows.at(-1)!.seq;
      for (const row of rows) handlers.get(row.event)?.(row);
      expect(scores.every(match => match?.score.runs === 5 && match.commentary.length === 2)).toBe(true);
      expect(rest.take()).toEqual([]);

      await ball(0);
      await ball(6);
      const next = await broadcastsSince(db, cursor);
      for (const row of next.slice(2)) handlers.get(row.event)?.(row);
      await vi.waitFor(() => expect(scores.every(match => match?.score.runs === 11 && match.commentary.length === 4)).toBe(true), { timeout: 5000 });
      expect(matchReads()).toHaveLength(scores.length);
    } finally {
      feeds.forEach(feed => feed.close());
    }
  }, 15_000);
});
