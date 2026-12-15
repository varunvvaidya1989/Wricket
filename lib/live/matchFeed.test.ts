import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudLiveMatch } from '@/lib/supabase/liveMatchApi';
import { spectatorHistory } from '@/lib/wricket/presentation/spectatorHistory';
import {
  applyCardFeedMessage,
  applyMatchFeedMessage,
  applyMatchFeedMessages,
  createMatchFeed,
  eventsBehind,
  feedStateFromMatch,
  followMatchCards,
  followTopic,
  parseMatchFeedMessage,
  resetMatchFeedTopicsForTests,
  type MatchFeedMessage,
} from './matchFeed';
import { LIVE_MATCHES_TOPIC, matchFeedTopic, type MatchFeedEventRow } from './matchFeedContract';

// ---------------------------------------------------------------------------
// Supabase Realtime and React Native are mocked: no server is reachable in tests.
// ---------------------------------------------------------------------------

interface FakeChannel {
  topic: string;
  options: unknown;
  handlers: Map<string, (message: { event?: string; payload?: unknown }) => void>;
  statusCallback?: (status: string, error?: Error) => void;
  removed: boolean;
  on: (type: string, filter: { event: string }, callback: (message: { event?: string; payload?: unknown }) => void) => FakeChannel;
  subscribe: (callback?: (status: string, error?: Error) => void) => FakeChannel;
}

const realtime = vi.hoisted(() => ({
  channels: [] as FakeChannel[],
  calls: [] as string[],
  setAuth: undefined as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove: () => undefined }) } }));
vi.mock('@/lib/supabase/client', () => {
  realtime.setAuth = vi.fn(async () => { realtime.calls.push('setAuth'); });
  return {
    getSupabaseClient: () => ({
      realtime: { setAuth: realtime.setAuth },
      channel: (topic: string, options: unknown) => {
        realtime.calls.push(`channel:${topic}`);
        const channel: FakeChannel = {
          topic, options, handlers: new Map(), removed: false,
          on(_type, filter, callback) { channel.handlers.set(filter.event, callback); return channel; },
          subscribe(callback) { channel.statusCallback = callback; return channel; },
        };
        realtime.channels.push(channel);
        return channel;
      },
      removeChannel: async (channel: FakeChannel) => { channel.removed = true; return 'ok'; },
    }),
  };
});

const MATCH_ID = 'm1';

// ---------------------------------------------------------------------------
// A tiny fake server: it keeps the rows liveMatchApi.get reads, emits the
// messages the database triggers would broadcast, and can produce a full reload.
// ---------------------------------------------------------------------------

interface ServerInnings { id: string; sequence: number; battingTeamId: string; status: string; totalRuns: number; totalWickets: number; totalBalls: number }

class FakeServer {
  events: MatchFeedEventRow[] = [];
  sequence = 0;
  innings: ServerInnings[] = [{ id: 'i1', sequence: 1, battingTeamId: 'ta', status: 'IN_PROGRESS', totalRuns: 0, totalWickets: 0, totalBalls: 0 }];
  status = 'IN_PROGRESS';
  players: Record<string, string> = { p1: 'Asha', p2: 'Bela', p3: 'Chen', p4: 'Dev', p5: 'Eli' };
  clock = Date.parse('2026-12-14T10:00:00Z');
  snapshotAt = new Date(this.clock).toISOString();
  outbox: MatchFeedMessage[] = [];

  private tick(): string { this.clock += 1000; return new Date(this.clock).toISOString(); }
  private current(): ServerInnings { return this.innings.find(item => item.status === 'IN_PROGRESS') ?? this.innings[this.innings.length - 1]; }

  private recompute() {
    // Totals from the balls that are not reversed, like the scoring pipeline.
    const reversed = new Set(this.events.filter(event => event.kind === 'BALL_CORRECTED').map(event => String(event.payload.target_client_event_id)));
    for (const innings of this.innings) {
      const balls = this.events.filter(event => event.kind === 'BALL_RECORDED' && event.payload.innings_id === innings.id && !reversed.has(event.client_event_id ?? event.id));
      innings.totalRuns = balls.reduce((sum, ball) => sum + Number(ball.payload.runs_bat ?? 0) + Number(ball.payload.runs_extra ?? 0), 0);
      innings.totalWickets = balls.filter(ball => ball.payload.is_wicket).length;
      innings.totalBalls = balls.filter(ball => ball.payload.is_legal).length;
    }
  }

  private snapshot() {
    this.recompute();
    const innings = this.current();
    this.snapshotAt = this.tick();
    this.outbox.push({ kind: 'snapshot', data: {
      matchId: MATCH_ID, inningsId: innings.id, runs: innings.totalRuns, wickets: innings.totalWickets,
      legalBalls: innings.totalBalls, latestSequence: this.sequence, updatedAt: this.snapshotAt,
    } });
  }

  insert(kind: string, payload: Record<string, unknown>): MatchFeedEventRow {
    this.sequence += 1;
    const row: MatchFeedEventRow = { id: `e${this.sequence}`, match_id: MATCH_ID, sequence: this.sequence, kind, payload, created_at: this.tick(), client_event_id: `c${this.sequence}` };
    this.events.push(row);
    this.outbox.push({ kind: 'event', data: { matchId: MATCH_ID, event: row } });
    this.snapshot();
    return row;
  }

  ball(runs: number, options: { wicket?: boolean; striker?: string; bowler?: string; legal?: boolean } = {}) {
    return this.insert('BALL_RECORDED', {
      innings_id: this.current().id, striker_id: options.striker ?? 'p1', non_striker_id: 'p2', bowler_id: options.bowler ?? 'p3',
      runs_bat: runs, runs_extra: options.legal === false ? 1 : 0, is_legal: options.legal !== false, is_wicket: Boolean(options.wicket),
      ...(options.wicket ? { out_player_id: options.striker ?? 'p1' } : {}),
    });
  }

  undo(target: MatchFeedEventRow) {
    return this.insert('BALL_CORRECTED', { innings_id: this.current().id, target_client_event_id: target.client_event_id });
  }

  remove(row: MatchFeedEventRow) {
    this.events = this.events.filter(event => event.id !== row.id);
    this.outbox.push({ kind: 'event_removed', data: { matchId: MATCH_ID, id: row.id, sequence: row.sequence } });
    this.snapshot();
  }

  drain(): MatchFeedMessage[] { const messages = this.outbox; this.outbox = []; return messages; }

  /** What liveMatchApi.get would return now (same projection rules as loadRelated). */
  reload(): CloudLiveMatch {
    this.recompute();
    const current = this.current();
    const usedPlayers = new Set(this.events.flatMap(event => ['striker_id', 'non_striker_id', 'bowler_id', 'out_player_id', 'fielder_id', 'assistant_fielder_id']
      .map(key => event.payload[key]).filter((value): value is string => typeof value === 'string')));
    return {
      id: MATCH_ID, tournamentName: 'Cup', format: 'TURF', status: this.status, rules: {},
      teamA: { id: 'ta', name: 'Team A', shortName: 'TA' }, teamB: { id: 'tb', name: 'Team B', shortName: 'TB' },
      innings: { id: current.id, sequence: current.sequence, battingTeamId: current.battingTeamId, isFollowOn: false },
      allInnings: this.innings.map(item => ({ id: item.id, sequence: item.sequence, battingTeamId: item.battingTeamId, isFollowOn: false, status: item.status, totalRuns: item.totalRuns, totalWickets: item.totalWickets, totalBalls: item.totalBalls })),
      score: { runs: current.totalRuns, wickets: current.totalWickets, legalBalls: current.totalBalls, latestSequence: this.sequence, updatedAt: this.snapshotAt },
      commentary: [...this.events].sort((a, b) => b.sequence - a.sequence).map(event => ({
        id: event.id, clientEventId: event.client_event_id ?? undefined, sequence: event.sequence, kind: event.kind, payload: event.payload, createdAt: event.created_at,
      })),
      scorecard: {},
      playerNames: Object.fromEntries(Object.entries(this.players).filter(([id]) => usedPlayers.has(id))),
    };
  }
}

/** Fields the feed is responsible for keeping equal to a full reload. */
function feedView(match: CloudLiveMatch) {
  return { status: match.status, innings: match.innings, allInnings: match.allInnings, score: match.score, commentary: match.commentary };
}

function eventMessage(row: Partial<MatchFeedEventRow> & { id: string; sequence: number }): MatchFeedMessage {
  return { kind: 'event', data: { matchId: MATCH_ID, event: { match_id: MATCH_ID, kind: 'BALL_RECORDED', payload: {}, created_at: '2026-12-14T10:00:00Z', ...row } } };
}

// ---------------------------------------------------------------------------
// Pure logic
// ---------------------------------------------------------------------------

describe('parseMatchFeedMessage', () => {
  it('parses each message kind', () => {
    expect(parseMatchFeedMessage('event', { matchId: 'm1', event: { id: 'e1', match_id: 'm1', sequence: '7', kind: 'BALL_RECORDED', payload: { runs_bat: 4 }, created_at: 't' } }))
      .toEqual({ kind: 'event', data: { matchId: 'm1', event: { id: 'e1', match_id: 'm1', sequence: 7, kind: 'BALL_RECORDED', payload: { runs_bat: 4 }, created_at: 't', client_event_id: null } } });
    expect(parseMatchFeedMessage('event_removed', { matchId: 'm1', id: 'e1', sequence: 7 })).toEqual({ kind: 'event_removed', data: { matchId: 'm1', id: 'e1', sequence: 7 } });
    expect(parseMatchFeedMessage('snapshot', { matchId: 'm1', inningsId: null, runs: 10, wickets: 1, legalBalls: 12, latestSequence: 9, updatedAt: 't' }))
      .toEqual({ kind: 'snapshot', data: { matchId: 'm1', inningsId: null, runs: 10, wickets: 1, legalBalls: 12, latestSequence: 9, updatedAt: 't' } });
    expect(parseMatchFeedMessage('match', { matchId: 'm1', status: 'COMPLETED', updatedAt: 't' })).toEqual({ kind: 'match', data: { matchId: 'm1', status: 'COMPLETED', updatedAt: 't' } });
  });

  it('rejects malformed payloads and unknown events', () => {
    expect(parseMatchFeedMessage('event', null)).toBeUndefined();
    expect(parseMatchFeedMessage('event', { matchId: 'm1' })).toBeUndefined();
    expect(parseMatchFeedMessage('event', { matchId: 'm1', event: { id: 'e1', sequence: 'x', kind: 'BALL_RECORDED', created_at: 't' } })).toBeUndefined();
    expect(parseMatchFeedMessage('snapshot', { matchId: 'm1', runs: 1 })).toBeUndefined();
    expect(parseMatchFeedMessage('event_removed', { matchId: 'm1', id: 'e1' })).toBeUndefined();
    expect(parseMatchFeedMessage('other', { matchId: 'm1' })).toBeUndefined();
    expect(parseMatchFeedMessage('match', { status: 'LIVE' })).toBeUndefined();
  });
});

describe('applyMatchFeedMessage', () => {
  const base = () => {
    const server = new FakeServer();
    server.ball(1); server.ball(4);
    server.drain();
    return { server, state: feedStateFromMatch(server.reload()) };
  };

  it('inserts events newest first and ignores duplicates', () => {
    const { state } = base();
    const first = applyMatchFeedMessage(state, eventMessage({ id: 'e3', sequence: 3, payload: { striker_id: 'p1', bowler_id: 'p3' } }));
    expect(first.changed).toBe(true);
    expect(first.resync).toBeUndefined();
    expect(first.state.match.commentary.map(event => event.sequence)).toEqual([3, 2, 1]);
    expect(first.state.eventCursor).toBe(3);
    const again = applyMatchFeedMessage(first.state, eventMessage({ id: 'e3', sequence: 3 }));
    expect(again.changed).toBe(false);
    expect(again.state).toBe(first.state);
  });

  it('keeps a late older event in order', () => {
    const { state } = base();
    const withoutFirst = { ...state, match: { ...state.match, commentary: state.match.commentary.filter(event => event.sequence !== 1) } };
    const result = applyMatchFeedMessage(withoutFirst, eventMessage({ id: 'e1', sequence: 1 }));
    expect(result.state.match.commentary.map(event => event.sequence)).toEqual([2, 1]);
  });

  it('asks for a resync on a sequence gap without applying the event', () => {
    const { state } = base();
    const result = applyMatchFeedMessage(state, eventMessage({ id: 'e5', sequence: 5 }));
    expect(result).toEqual({ state, changed: false, resync: 'sequence-gap' });
  });

  it('asks for a resync when an event names a player we have no name for', () => {
    const { state } = base();
    const result = applyMatchFeedMessage(state, eventMessage({ id: 'e3', sequence: 3, payload: { striker_id: 'p9', bowler_id: 'p3' } }));
    expect(result.changed).toBe(true);
    expect(result.resync).toBe('unknown-player');
  });

  it('applies structural events but asks for a resync', () => {
    const { state } = base();
    const result = applyMatchFeedMessage(state, eventMessage({ id: 'e3', sequence: 3, kind: 'INNINGS_CLOSED' }));
    expect(result.changed).toBe(true);
    expect(result.resync).toBe('structural-event');
  });

  it('removes deleted events and ignores unknown ids', () => {
    const { state } = base();
    const removed = applyMatchFeedMessage(state, { kind: 'event_removed', data: { matchId: MATCH_ID, id: 'e2', sequence: 2 } });
    expect(removed.state.match.commentary.map(event => event.id)).toEqual(['e1']);
    expect(removed.state.eventCursor).toBe(2);
    const unknown = applyMatchFeedMessage(state, { kind: 'event_removed', data: { matchId: MATCH_ID, id: 'zz', sequence: 9 } });
    expect(unknown.changed).toBe(false);
  });

  it('updates the score and the current innings totals from a snapshot', () => {
    const { state } = base();
    const result = applyMatchFeedMessage(state, { kind: 'snapshot', data: { matchId: MATCH_ID, inningsId: 'i1', runs: 11, wickets: 1, legalBalls: 3, latestSequence: 3, updatedAt: '2026-12-14T11:00:00Z' } });
    expect(result.changed).toBe(true);
    expect(result.state.match.score).toMatchObject({ runs: 11, wickets: 1, legalBalls: 3, latestSequence: 3, updatedAt: '2026-12-14T11:00:00Z' });
    expect(result.state.match.allInnings[0]).toMatchObject({ totalRuns: 11, totalWickets: 1, totalBalls: 3 });
    expect(eventsBehind(result.state)).toBe(true);
  });

  it('ignores an older snapshot and an identical one', () => {
    const { state } = base();
    const older = applyMatchFeedMessage(state, { kind: 'snapshot', data: { matchId: MATCH_ID, inningsId: 'i1', runs: 99, wickets: 0, legalBalls: 1, latestSequence: 1, updatedAt: '2026-12-14T09:00:00Z' } });
    expect(older.changed).toBe(false);
    const score = state.match.score;
    const same = applyMatchFeedMessage(state, { kind: 'snapshot', data: { matchId: MATCH_ID, inningsId: 'i1', runs: score.runs, wickets: score.wickets, legalBalls: score.legalBalls, latestSequence: score.latestSequence, updatedAt: score.updatedAt! } });
    expect(same.changed).toBe(false);
    expect(same.state).toBe(state);
  });

  it('asks for a resync when the snapshot is for another innings', () => {
    const { state } = base();
    const result = applyMatchFeedMessage(state, { kind: 'snapshot', data: { matchId: MATCH_ID, inningsId: 'i2', runs: 0, wickets: 0, legalBalls: 0, latestSequence: 3, updatedAt: '2026-12-14T11:00:00Z' } });
    expect(result.resync).toBe('innings-changed');
  });

  it('asks for one refetch on a match change and ignores other matches', () => {
    const { state } = base();
    expect(applyMatchFeedMessage(state, { kind: 'match', data: { matchId: MATCH_ID, status: 'COMPLETED', updatedAt: 't' } })).toEqual({ state, changed: false, resync: 'match-changed' });
    expect(applyMatchFeedMessage(state, { kind: 'match', data: { matchId: 'other', status: 'COMPLETED', updatedAt: 't' } })).toEqual({ state, changed: false });
    expect(applyMatchFeedMessage(state, eventMessage({ id: 'x', sequence: 3 }))).toMatchObject({ changed: true });
    expect(applyMatchFeedMessage(state, { kind: 'event', data: { matchId: 'other', event: { id: 'x', match_id: 'other', sequence: 3, kind: 'BALL_RECORDED', payload: {}, created_at: 't' } } }).changed).toBe(false);
  });

  it('does not mutate the input state', () => {
    const { state } = base();
    const before = JSON.stringify(state);
    applyMatchFeedMessages(state, [
      eventMessage({ id: 'e3', sequence: 3 }),
      { kind: 'snapshot', data: { matchId: MATCH_ID, inningsId: 'i1', runs: 50, wickets: 2, legalBalls: 8, latestSequence: 3, updatedAt: '2026-12-14T11:00:00Z' } },
      { kind: 'event_removed', data: { matchId: MATCH_ID, id: 'e1', sequence: 1 } },
    ]);
    expect(JSON.stringify(state)).toBe(before);
  });
});

describe('applying messages equals a full reload', () => {
  const replay = (setup: (server: FakeServer) => void, play: (server: FakeServer) => void) => {
    const server = new FakeServer();
    setup(server);
    server.drain();
    const start = feedStateFromMatch(server.reload());
    play(server);
    const messages = server.drain();
    const applied = applyMatchFeedMessages(start, messages);
    return { server, applied, messages };
  };

  it('for ordinary balls, boundaries and wickets', () => {
    const { server, applied } = replay(s => { s.ball(1); }, s => { s.ball(4); s.ball(0, { wicket: true }); s.ball(6); s.ball(1, { legal: false }); });
    expect(applied.resync).toEqual([]);
    expect(feedView(applied.state.match)).toEqual(feedView(server.reload()));
    expect(eventsBehind(applied.state)).toBe(false);
  });

  it('for undo sequences (corrections), including what spectators see', () => {
    const { server, applied } = replay(s => { s.ball(1); }, s => {
      const four = s.ball(4);
      s.undo(four);
      const six = s.ball(6, { wicket: true });
      s.undo(six);
      s.ball(2);
    });
    const reloaded = server.reload();
    expect(applied.resync).toEqual([]);
    expect(feedView(applied.state.match)).toEqual(feedView(reloaded));
    expect(spectatorHistory(applied.state.match.commentary)).toEqual(spectatorHistory(reloaded.commentary));
    expect(applied.state.match.score).toMatchObject({ runs: 3, wickets: 0, legalBalls: 2 });
  });

  it('for deleted events', () => {
    const { server, applied } = replay(s => { s.ball(1); s.ball(2); }, s => {
      const ball = s.ball(4);
      s.remove(ball);
      s.ball(3);
    });
    expect(feedView(applied.state.match)).toEqual(feedView(server.reload()));
  });

  it('when messages are delivered twice', () => {
    const { server, messages } = replay(s => { s.ball(1); }, s => { const ball = s.ball(4); s.undo(ball); s.ball(1); });
    const start = (() => { const fresh = new FakeServer(); fresh.ball(1); fresh.drain(); return feedStateFromMatch(fresh.reload()); })();
    const doubled = messages.flatMap(message => [message, message]);
    expect(feedView(applyMatchFeedMessages(start, doubled).state.match)).toEqual(feedView(server.reload()));
  });

  it('over a long deterministic random innings with undos', () => {
    let seed = 42;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const { server, applied } = replay(s => { s.ball(1); }, s => {
      const recent: MatchFeedEventRow[] = [];
      for (let step = 0; step < 200; step += 1) {
        const roll = random();
        if (roll < 0.12 && recent.length) s.undo(recent.pop()!);
        else recent.push(s.ball([0, 1, 2, 4, 6][Math.floor(random() * 5)], { wicket: random() < 0.05, legal: random() > 0.06, striker: random() < 0.5 ? 'p1' : 'p2' }));
      }
    });
    expect(applied.resync).toEqual([]);
    expect(feedView(applied.state.match)).toEqual(feedView(server.reload()));
  });

  it('flags a new batter for a resync, after which the reload has the name', () => {
    const { server, applied } = replay(s => { s.ball(1); }, s => { s.ball(0, { striker: 'p4' }); });
    expect(applied.resync).toEqual(['unknown-player']);
    expect(server.reload().playerNames.p4).toBe('Dev');
    // Everything but the names already matches.
    expect(feedView(applied.state.match)).toEqual(feedView(server.reload()));
  });
});

describe('applyCardFeedMessage', () => {
  const card = () => { const server = new FakeServer(); server.ball(1); return server.reload(); };

  it('applies snapshots in place', () => {
    const result = applyCardFeedMessage(card(), { kind: 'snapshot', data: { matchId: MATCH_ID, inningsId: 'i1', runs: 20, wickets: 2, legalBalls: 9, latestSequence: 5, updatedAt: '2026-12-14T11:00:00Z' } });
    expect(result.refresh).toBe(false);
    expect(result.match.score).toMatchObject({ runs: 20, wickets: 2, legalBalls: 9 });
  });

  it('refreshes on match changes, new innings and structural events only', () => {
    const match = card();
    expect(applyCardFeedMessage(match, { kind: 'match', data: { matchId: MATCH_ID, status: 'COMPLETED', updatedAt: 't' } }).refresh).toBe(true);
    expect(applyCardFeedMessage(match, { kind: 'snapshot', data: { matchId: MATCH_ID, inningsId: 'i2', runs: 0, wickets: 0, legalBalls: 0, latestSequence: 5, updatedAt: '2026-12-14T11:00:00Z' } }).refresh).toBe(true);
    expect(applyCardFeedMessage(match, eventMessage({ id: 'x', sequence: 2, kind: 'INNINGS_STARTED' })).refresh).toBe(true);
    expect(applyCardFeedMessage(match, eventMessage({ id: 'x', sequence: 2 })).refresh).toBe(false);
    expect(applyCardFeedMessage(match, { kind: 'event_removed', data: { matchId: MATCH_ID, id: 'e1', sequence: 1 } })).toEqual({ match, refresh: false });
  });
});

// ---------------------------------------------------------------------------
// Realtime client
// ---------------------------------------------------------------------------

function channelFor(topic: string): FakeChannel {
  const channel = [...realtime.channels].reverse().find(item => item.topic === topic && !item.removed);
  if (!channel) throw new Error(`no channel for ${topic}`);
  return channel;
}

function broadcast(topic: string, message: MatchFeedMessage) {
  const channel = channelFor(topic);
  channel.handlers.get(message.kind)?.({ event: message.kind, payload: message.data });
}

const flush = async () => { await vi.advanceTimersByTimeAsync(0); };

describe('createMatchFeed', () => {
  let server: FakeServer;
  let load: ReturnType<typeof vi.fn<(id: string) => Promise<CloudLiveMatch | null>>>;
  let foreground: () => void;
  const updates: { match: CloudLiveMatch | null; cause: string }[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    resetMatchFeedTopicsForTests();
    realtime.channels.length = 0;
    realtime.calls.length = 0;
    updates.length = 0;
    server = new FakeServer();
    server.ball(1);
    server.drain();
    load = vi.fn(async () => server.reload());
  });
  afterEach(() => { vi.useRealTimers(); });

  const open = (extra: Partial<Parameters<typeof createMatchFeed>[0]> = {}) => createMatchFeed({
    matchId: MATCH_ID,
    load,
    onUpdate: (match, cause) => updates.push({ match, cause }),
    subscribeForeground: callback => { foreground = callback; return () => undefined; },
    ...extra,
  });

  const subscribed = async () => {
    channelFor(matchFeedTopic(MATCH_ID)).statusCallback?.('SUBSCRIBED');
    await flush();
  };

  it('joins the private topic with the session token before performing one initial read', async () => {
    const feed = open();
    await flush();
    expect(load).not.toHaveBeenCalled();
    expect(realtime.calls).toEqual(['setAuth', `channel:${matchFeedTopic(MATCH_ID)}`]);
    expect(channelFor(matchFeedTopic(MATCH_ID)).options).toEqual({ config: { private: true } });
    expect(realtime.setAuth).toHaveBeenCalledWith();
    expect(updates).toHaveLength(0);
    await subscribed();
    expect(load).toHaveBeenCalledTimes(1);
    feed.close();
  });

  it('applies messages incrementally without reading the database', async () => {
    const feed = open();
    await flush();
    await subscribed();
    const loads = load.mock.calls.length;
    server.ball(4);
    server.ball(6);
    for (const message of server.drain()) broadcast(matchFeedTopic(MATCH_ID), message);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(loads);
    const last = updates.at(-1)!;
    expect(last.cause).toBe('message');
    expect(feedView(last.match!)).toEqual(feedView(server.reload()));
    feed.close();
  });

  it('reloads once after a burst of match changes (debounced)', async () => {
    const feed = open();
    await flush();
    await subscribed();
    const loads = load.mock.calls.length;
    for (let index = 0; index < 5; index += 1) broadcast(matchFeedTopic(MATCH_ID), { kind: 'match', data: { matchId: MATCH_ID, status: 'IN_PROGRESS', updatedAt: 't' } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(loads + 1);
    feed.close();
  });

  it('resyncs on a sequence gap', async () => {
    const feed = open();
    await flush();
    await subscribed();
    const loads = load.mock.calls.length;
    server.ball(4);
    server.ball(6);
    const messages = server.drain();
    // Lose the first ball's messages.
    for (const message of messages.slice(2)) broadcast(matchFeedTopic(MATCH_ID), message);
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(loads + 1);
    expect(feedView(updates.at(-1)!.match!)).toEqual(feedView(server.reload()));
    feed.close();
  });

  it('resyncs when the score runs ahead and the events never arrive', async () => {
    const feed = open({ eventsGraceMs: 1500 });
    await flush();
    await subscribed();
    const loads = load.mock.calls.length;
    server.ball(4);
    const [, snapshot] = server.drain();
    broadcast(matchFeedTopic(MATCH_ID), snapshot);
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(loads);
    await vi.advanceTimersByTimeAsync(600);
    expect(load).toHaveBeenCalledTimes(loads + 1);
    feed.close();
  });

  it('does not resync when the event arrives just after its snapshot', async () => {
    const feed = open();
    await flush();
    await subscribed();
    const loads = load.mock.calls.length;
    server.ball(4);
    const [event, snapshot] = server.drain();
    broadcast(matchFeedTopic(MATCH_ID), snapshot);
    broadcast(matchFeedTopic(MATCH_ID), event);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(loads);
    feed.close();
  });

  it('resyncs for a new batter, on re-subscribe and on foreground', async () => {
    const feed = open();
    await flush();
    await subscribed();
    let loads = load.mock.calls.length;
    server.ball(0, { striker: 'p5' });
    for (const message of server.drain()) broadcast(matchFeedTopic(MATCH_ID), message);
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(loads + 1);
    expect(updates.at(-1)!.match!.playerNames.p5).toBe('Eli');

    loads = load.mock.calls.length;
    channelFor(matchFeedTopic(MATCH_ID)).statusCallback?.('CHANNEL_ERROR', new Error('socket closed'));
    channelFor(matchFeedTopic(MATCH_ID)).statusCallback?.('SUBSCRIBED');
    await flush();
    expect(load).toHaveBeenCalledTimes(loads + 1);

    foreground();
    await flush();
    expect(load).toHaveBeenCalledTimes(loads + 2);
    feed.close();
  });

  it('reports connection health', async () => {
    const connection: [boolean, string | undefined][] = [];
    const feed = open({ onConnectionChange: (ok, message) => connection.push([ok, message]) });
    await flush();
    await subscribed();
    channelFor(matchFeedTopic(MATCH_ID)).statusCallback?.('TIMED_OUT');
    channelFor(matchFeedTopic(MATCH_ID)).statusCallback?.('SUBSCRIBED');
    await flush();
    expect(connection).toEqual([[true, undefined], [false, 'Live updates are temporarily unavailable'], [true, undefined]]);
    feed.close();
  });

  it('keeps messages that arrive during a reload and re-applies them on top', async () => {
    let release: (value: CloudLiveMatch) => void = () => undefined;
    const feed = open();
    await flush();
    await subscribed();
    // Next load is slow and returns the state from before the new ball.
    const stale = server.reload();
    load.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    feed.resync();
    server.ball(4);
    for (const message of server.drain()) broadcast(matchFeedTopic(MATCH_ID), message);
    release(stale);
    await flush();
    expect(feedView(updates.at(-1)!.match!)).toEqual(feedView(server.reload()));
    feed.close();
  });

  it('reports load errors and keeps working', async () => {
    const errors: unknown[] = [];
    load.mockRejectedValueOnce(new Error('offline'));
    const feed = open({ onLoadError: cause => errors.push(cause) });
    await flush();
    await subscribed();
    expect(errors).toHaveLength(1);
    feed.resync();
    await flush();
    expect(updates.at(-1)!.cause).toBe('load');
    feed.close();
  });

  it('emits null for a match that cannot be read', async () => {
    load.mockResolvedValue(null);
    const feed = open();
    await flush();
    await subscribed();
    expect(updates).toEqual([{ match: null, cause: 'load' }]);
    feed.close();
  });

  it('resyncs on an unreadable message', async () => {
    const feed = open();
    await flush();
    await subscribed();
    const loads = load.mock.calls.length;
    channelFor(matchFeedTopic(MATCH_ID)).handlers.get('snapshot')?.({ event: 'snapshot', payload: { matchId: MATCH_ID, runs: 'lots' } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(loads + 1);
    feed.close();
  });

  it('stops after close and removes the channel', async () => {
    const feed = open();
    await flush();
    await subscribed();
    const channel = channelFor(matchFeedTopic(MATCH_ID));
    feed.close();
    const count = updates.length;
    server.ball(4);
    for (const message of server.drain()) channel.handlers.get(message.kind)?.({ event: message.kind, payload: message.data });
    await vi.advanceTimersByTimeAsync(5000);
    expect(updates).toHaveLength(count);
    expect(channel.removed).toBe(true);
  });

  it('shares one channel between feeds of the same match', async () => {
    const first = open();
    await flush();
    await subscribed();
    const secondUpdates: unknown[] = [];
    const second = createMatchFeed({ matchId: MATCH_ID, load, onUpdate: match => secondUpdates.push(match), subscribeForeground: () => () => undefined });
    await flush();
    expect(realtime.channels.filter(channel => channel.topic === matchFeedTopic(MATCH_ID))).toHaveLength(1);
    // Late joiner was told the channel is live, so it synced as well.
    expect(secondUpdates).toHaveLength(1);
    first.close();
    expect(channelFor(matchFeedTopic(MATCH_ID)).removed).toBe(false);
    second.close();
    expect(realtime.channels[0].removed).toBe(true);
  });

  it('loads when the initial join stalls and refreshes once the connection succeeds', async () => {
    const feed = open();
    await vi.advanceTimersByTimeAsync(2000);
    expect(load).toHaveBeenCalledTimes(1);
    await subscribed();
    expect(load).toHaveBeenCalledTimes(2);
    feed.close();
  });

  it('recovers shared feeds after CLOSED and tells late listeners about the outage', async () => {
    const connection = vi.fn();
    const feed = open({ onConnectionChange: connection });
    await flush();
    await subscribed();
    const previous = channelFor(matchFeedTopic(MATCH_ID));
    previous.statusCallback?.('CLOSED');
    expect(connection).toHaveBeenLastCalledWith(false, 'Live updates are temporarily unavailable');

    const lateStatus = vi.fn();
    const stop = followTopic(matchFeedTopic(MATCH_ID), { onMessage: vi.fn(), onStatus: lateStatus });
    await flush();
    expect(lateStatus).toHaveBeenLastCalledWith('CLOSED', expect.anything());
    await vi.advanceTimersByTimeAsync(1000);
    expect(previous.removed).toBe(true);
    expect(realtime.channels).toHaveLength(2);
    await subscribed();
    expect(lateStatus).toHaveBeenLastCalledWith('SUBSCRIBED', { first: false, message: undefined });
    expect(connection).toHaveBeenLastCalledWith(true, undefined);
    expect(load).toHaveBeenCalledTimes(2);
    channelFor(matchFeedTopic(MATCH_ID)).statusCallback?.('CLOSED');
    feed.close();
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(realtime.channels).toHaveLength(2);
  });
});

describe('followTopic', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMatchFeedTopicsForTests();
    realtime.channels.length = 0;
    realtime.calls.length = 0;
  });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for a closing channel before joining the same topic again', async () => {
    const stop = followTopic(LIVE_MATCHES_TOPIC, { onMessage: () => undefined });
    await flush();
    stop();
    const received: string[] = [];
    const stopAgain = followTopic(LIVE_MATCHES_TOPIC, { onMessage: event => received.push(event) });
    await flush();
    expect(realtime.channels).toHaveLength(2);
    expect(realtime.channels[0].removed).toBe(true);
    channelFor(LIVE_MATCHES_TOPIC).handlers.get('match')?.({ event: 'match', payload: {} });
    expect(received).toEqual(['match']);
    stopAgain();
  });
});

describe('followMatchCards', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetMatchFeedTopicsForTests();
    realtime.channels.length = 0;
  });
  afterEach(() => { vi.useRealTimers(); });

  it('follows up to the cap and polls the rest', async () => {
    const ids = Array.from({ length: 25 }, (_, index) => `m${index}`);
    const refreshed: string[] = [];
    const stop = followMatchCards(ids, { onMessage: () => undefined, onRefresh: id => refreshed.push(id) }, { maxChannels: 20, pollMs: 30_000 });
    await flush();
    expect(realtime.channels).toHaveLength(20);
    expect(refreshed).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(refreshed).toEqual(['m20', 'm21', 'm22', 'm23', 'm24']);
    stop();
    expect(realtime.channels.every(channel => channel.removed)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshed).toHaveLength(5);
  });

  it('routes parsed messages per match and refreshes after a rejoin or a bad message', async () => {
    const messages: [string, string][] = [];
    const refreshed: string[] = [];
    const stop = followMatchCards(['a', 'b'], { onMessage: (id, message) => messages.push([id, message.kind]), onRefresh: id => refreshed.push(id) });
    await flush();
    channelFor(matchFeedTopic('b')).handlers.get('snapshot')?.({ event: 'snapshot', payload: { matchId: 'b', inningsId: null, runs: 1, wickets: 0, legalBalls: 1, latestSequence: 1, updatedAt: 't' } });
    channelFor(matchFeedTopic('a')).handlers.get('snapshot')?.({ event: 'snapshot', payload: { nonsense: true } });
    const channelA = channelFor(matchFeedTopic('a'));
    channelA.statusCallback?.('SUBSCRIBED');
    expect(refreshed).toEqual(['a']);
    channelA.statusCallback?.('SUBSCRIBED');
    expect(messages).toEqual([['b', 'snapshot']]);
    expect(refreshed).toEqual(['a', 'a']);
    stop();
  });
});
