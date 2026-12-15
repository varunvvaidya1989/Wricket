import { AppState } from 'react-native';

import { getSupabaseClient } from '@/lib/supabase/client';
import type { CloudLiveMatch, CloudMatchEvent } from '@/lib/supabase/liveMatchApi';

import {
  MATCH_FEED_EVENTS,
  matchFeedTopic,
  type MatchFeedEventMessage,
  type MatchFeedEventRemovedMessage,
  type MatchFeedMatchMessage,
  type MatchFeedSnapshotMessage,
} from './matchFeedContract';

/**
 * Live score feed client (scaling stage 1, behind isLiveBroadcastEnabled()).
 *
 * A viewer loads the match once, then applies the messages the server
 * broadcasts on `match-feed:<matchId>` instead of re-reading the whole match on
 * every ball. Anything the messages cannot express (a sequence gap, a new
 * innings, a batter we have no name for, a match row change, a reconnect, the
 * app returning to the foreground) triggers one full reload.
 *
 * The first half of this file is pure (applyMatchFeedMessage and friends) and is
 * what the tests pin down; the second half wires it to Supabase Realtime.
 */

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type MatchFeedMessage =
  | { kind: 'event'; data: MatchFeedEventMessage }
  | { kind: 'event_removed'; data: MatchFeedEventRemovedMessage }
  | { kind: 'snapshot'; data: MatchFeedSnapshotMessage }
  | { kind: 'match'; data: MatchFeedMatchMessage };

const FEED_EVENT_NAMES = Object.values(MATCH_FEED_EVENTS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** bigint columns can arrive as JSON numbers or numeric strings. */
function toNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function toText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Validates one broadcast (event name + payload). Returns undefined for anything
 * malformed: the caller resyncs rather than trusting a half-understood message.
 */
export function parseMatchFeedMessage(event: string, payload: unknown): MatchFeedMessage | undefined {
  if (!isRecord(payload)) return undefined;
  const matchId = toText(payload.matchId);
  if (!matchId) return undefined;
  switch (event) {
    case MATCH_FEED_EVENTS.event: {
      const row = payload.event;
      if (!isRecord(row)) return undefined;
      const id = toText(row.id);
      const sequence = toNumber(row.sequence);
      const kind = toText(row.kind);
      const createdAt = toText(row.created_at);
      if (!id || sequence === undefined || !kind || !createdAt) return undefined;
      return {
        kind: 'event',
        data: {
          matchId,
          event: {
            id,
            match_id: toText(row.match_id) ?? matchId,
            sequence,
            kind,
            payload: isRecord(row.payload) ? row.payload : {},
            created_at: createdAt,
            client_event_id: toText(row.client_event_id) ?? null,
          },
        },
      };
    }
    case MATCH_FEED_EVENTS.eventRemoved: {
      const id = toText(payload.id);
      const sequence = toNumber(payload.sequence);
      if (!id || sequence === undefined) return undefined;
      return { kind: 'event_removed', data: { matchId, id, sequence } };
    }
    case MATCH_FEED_EVENTS.snapshot: {
      const runs = toNumber(payload.runs);
      const wickets = toNumber(payload.wickets);
      const legalBalls = toNumber(payload.legalBalls);
      const latestSequence = toNumber(payload.latestSequence);
      const updatedAt = toText(payload.updatedAt);
      if (runs === undefined || wickets === undefined || legalBalls === undefined || latestSequence === undefined || !updatedAt) return undefined;
      return {
        kind: 'snapshot',
        data: { matchId, inningsId: toText(payload.inningsId) ?? null, runs, wickets, legalBalls, latestSequence, updatedAt },
      };
    }
    case MATCH_FEED_EVENTS.match: {
      return { kind: 'match', data: { matchId, status: toText(payload.status) ?? '', updatedAt: toText(payload.updatedAt) ?? '' } };
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Applying messages (pure)
// ---------------------------------------------------------------------------

/**
 * Event kinds whose effect is fully described by the event row plus the next
 * snapshot. Every other kind (innings started/closed, match completed, score
 * adjusted, XI set...) changes rows we do not receive, so it triggers a reload.
 */
export const INCREMENTAL_EVENT_KINDS: ReadonlySet<string> = new Set(['BALL_RECORDED', 'BALL_CORRECTED', 'BATTER_RETIRED']);

/** Payload keys that name players, as liveMatchApi.get resolves them into playerNames. */
export const EVENT_PLAYER_KEYS = ['striker_id', 'non_striker_id', 'bowler_id', 'out_player_id', 'fielder_id', 'assistant_fielder_id'] as const;

export type MatchFeedResyncReason =
  | 'sequence-gap'
  | 'unknown-player'
  | 'innings-changed'
  | 'structural-event'
  | 'match-changed'
  | 'events-behind'
  | 'invalid-message'
  | 'subscribed'
  | 'foreground'
  | 'manual';

export interface MatchFeedState {
  match: CloudLiveMatch;
  /** Highest event sequence received (loaded or broadcast). Detects gaps. */
  eventCursor: number;
}

export interface MatchFeedApplyResult {
  state: MatchFeedState;
  /** The match object changed (a new reference was produced). */
  changed: boolean;
  /** A full reload is needed. */
  resync?: MatchFeedResyncReason;
}

export function newestEventSequence(match: Pick<CloudLiveMatch, 'commentary'>): number {
  return match.commentary.reduce((max, event) => Math.max(max, event.sequence), 0);
}

export function feedStateFromMatch(match: CloudLiveMatch): MatchFeedState {
  return { match, eventCursor: newestEventSequence(match) };
}

/** The snapshot says the score has moved past events we have not received yet. */
export function eventsBehind(state: MatchFeedState): boolean {
  return state.match.score.latestSequence > state.eventCursor;
}

function toCloudEvent(message: MatchFeedEventMessage): CloudMatchEvent {
  const row = message.event;
  return {
    id: row.id,
    clientEventId: row.client_event_id ?? undefined,
    sequence: Number(row.sequence),
    kind: row.kind,
    payload: row.payload ?? {},
    createdAt: row.created_at,
  };
}

/** Same order as liveMatchApi.get: newest sequence first. */
function insertBySequenceDesc(events: readonly CloudMatchEvent[], event: CloudMatchEvent): CloudMatchEvent[] {
  const index = events.findIndex(existing => existing.sequence < event.sequence);
  if (index === -1) return [...events, event];
  return [...events.slice(0, index), event, ...events.slice(index)];
}

function referencesUnknownPlayer(event: CloudMatchEvent, playerNames: Record<string, string>): boolean {
  return EVENT_PLAYER_KEYS.some(key => {
    const value = event.payload[key];
    return typeof value === 'string' && value !== '' && !(value in playerNames);
  });
}

function isOlder(candidate: string, current: string | undefined): boolean {
  if (!current) return false;
  const next = Date.parse(candidate);
  const previous = Date.parse(current);
  return Number.isFinite(next) && Number.isFinite(previous) && next < previous;
}

/**
 * Applies a snapshot to the running score, mirroring how liveMatchApi.get reads
 * match_snapshots: the score, and the totals of the innings the scoreboard names.
 * `inningsChanged` means the snapshot is for an innings this match object does
 * not know as current: only a reload can fill in the innings rows.
 */
export function applySnapshotToMatch(match: CloudLiveMatch, snapshot: MatchFeedSnapshotMessage): { match: CloudLiveMatch; changed: boolean; inningsChanged: boolean } {
  if (snapshot.matchId !== match.id || isOlder(snapshot.updatedAt, match.score.updatedAt)) {
    return { match, changed: false, inningsChanged: false };
  }
  const inningsChanged = snapshot.inningsId !== null
    && (match.innings?.id !== snapshot.inningsId || !match.allInnings.some(item => item.id === snapshot.inningsId));
  const score = {
    ...match.score,
    runs: snapshot.runs,
    wickets: snapshot.wickets,
    legalBalls: snapshot.legalBalls,
    latestSequence: snapshot.latestSequence,
    updatedAt: snapshot.updatedAt,
  };
  // Reuse unchanged innings objects so memoised consumers can compare by reference.
  const allInnings = snapshot.inningsId === null ? match.allInnings : match.allInnings.map(item => item.id === snapshot.inningsId
    && (item.totalRuns !== snapshot.runs || item.totalWickets !== snapshot.wickets || item.totalBalls !== snapshot.legalBalls)
    ? { ...item, totalRuns: snapshot.runs, totalWickets: snapshot.wickets, totalBalls: snapshot.legalBalls }
    : item);
  const same = score.runs === match.score.runs && score.wickets === match.score.wickets && score.legalBalls === match.score.legalBalls
    && score.latestSequence === match.score.latestSequence && score.updatedAt === match.score.updatedAt
    && allInnings.every((item, index) => item === match.allInnings[index]);
  if (same) return { match, changed: false, inningsChanged };
  return { match: { ...match, score, allInnings }, changed: true, inningsChanged };
}

/**
 * Applies one broadcast message to a loaded match. Pure: never mutates `state`.
 *
 * Guarantees (pinned by tests): duplicates are ignored, events stay ordered by
 * sequence (newest first) like liveMatchApi.get, and applying the server's
 * messages in order yields what a full reload would return for the fields the
 * feed carries (commentary, score, current innings totals). Everything else is
 * flagged with `resync`.
 */
export function applyMatchFeedMessage(state: MatchFeedState, message: MatchFeedMessage): MatchFeedApplyResult {
  const { match } = state;
  if (message.data.matchId !== match.id) return { state, changed: false };

  switch (message.kind) {
    case 'event': {
      const event = toCloudEvent(message.data);
      if (match.commentary.some(existing => existing.id === event.id)) return { state, changed: false };
      if (event.sequence > state.eventCursor + 1) return { state, changed: false, resync: 'sequence-gap' };
      const next: MatchFeedState = {
        match: { ...match, commentary: insertBySequenceDesc(match.commentary, event) },
        eventCursor: Math.max(state.eventCursor, event.sequence),
      };
      const resync: MatchFeedResyncReason | undefined = !INCREMENTAL_EVENT_KINDS.has(event.kind) ? 'structural-event'
        : referencesUnknownPlayer(event, match.playerNames) ? 'unknown-player'
          : undefined;
      return { state: next, changed: true, resync };
    }
    case 'event_removed': {
      if (!match.commentary.some(event => event.id === message.data.id)) return { state, changed: false };
      return {
        state: { ...state, match: { ...match, commentary: match.commentary.filter(event => event.id !== message.data.id) } },
        changed: true,
      };
    }
    case 'snapshot': {
      const applied = applySnapshotToMatch(match, message.data);
      const next = applied.changed ? { ...state, match: applied.match } : state;
      return { state: next, changed: applied.changed, resync: applied.inningsChanged ? 'innings-changed' : undefined };
    }
    case 'match':
      return { state, changed: false, resync: 'match-changed' };
  }
}

/** Applies messages in order; resync reasons are collected, not acted on. */
export function applyMatchFeedMessages(state: MatchFeedState, messages: readonly MatchFeedMessage[]): { state: MatchFeedState; resync: MatchFeedResyncReason[] } {
  const resync: MatchFeedResyncReason[] = [];
  let current = state;
  for (const message of messages) {
    const result = applyMatchFeedMessage(current, message);
    current = result.state;
    if (result.resync) resync.push(result.resync);
  }
  return { state: current, resync };
}

/**
 * Live score cards (Live tab, tournament live list) only show the score, the
 * current innings and the status: apply snapshots in place and ask for a
 * summary refresh for anything structural.
 */
export function applyCardFeedMessage(match: CloudLiveMatch, message: MatchFeedMessage): { match: CloudLiveMatch; refresh: boolean } {
  if (message.data.matchId !== match.id) return { match, refresh: false };
  switch (message.kind) {
    case 'snapshot': {
      const applied = applySnapshotToMatch(match, message.data);
      return { match: applied.match, refresh: applied.inningsChanged };
    }
    case 'event':
      return { match, refresh: !INCREMENTAL_EVENT_KINDS.has(message.data.event.kind) };
    case 'event_removed':
      return { match, refresh: false };
    case 'match':
      return { match, refresh: true };
  }
}

// ---------------------------------------------------------------------------
// Realtime topics (one channel per topic, shared by every listener)
// ---------------------------------------------------------------------------

export type TopicStatus = 'SUBSCRIBED' | 'CHANNEL_ERROR' | 'TIMED_OUT' | 'CLOSED';

export interface TopicListener {
  onMessage: (event: string, payload: unknown) => void;
  /** `first` is false when the channel re-subscribes after a drop. */
  onStatus?: (status: TopicStatus, detail: { first: boolean; message?: string }) => void;
}

interface RealtimeChannelLike {
  on: (type: 'broadcast', filter: { event: string }, callback: (message: { event?: string; payload?: unknown }) => void) => RealtimeChannelLike;
  subscribe: (callback?: (status: string, error?: Error) => void) => unknown;
}

interface TopicEntry {
  listeners: Set<TopicListener>;
  channel?: RealtimeChannelLike;
  subscribedOnce: boolean;
  status?: TopicStatus;
  message?: string;
  retryTimer?: ReturnType<typeof setTimeout>;
  retryDelayMs: number;
  closed: boolean;
}

const topics = new Map<string, TopicEntry>();
/** Channels being removed, per topic: a new join waits so supabase-js does not hand back the closing channel. */
const removals = new Map<string, Promise<unknown>>();

/** Broadcast event names a topic listens to. */
const TOPIC_EVENTS = FEED_EVENT_NAMES;
const TOPIC_RETRY_MS = 1000;
const TOPIC_MAX_RETRY_MS = 30_000;

/**
 * Listens to a private Realtime Broadcast topic. Every caller for the same topic
 * shares one channel (supabase-js returns the existing channel for a topic, so
 * two independent channels would tear each other down). The realtime auth token
 * is refreshed from the current session before joining, so signed-in users join
 * as themselves and guests with the anon key.
 */
export function followTopic(topic: string, listener: TopicListener): () => void {
  let entry = topics.get(topic);
  if (!entry) {
    const created: TopicEntry = {
      listeners: new Set(), subscribedOnce: false, retryDelayMs: TOPIC_RETRY_MS, closed: false,
    };
    entry = created;
    topics.set(topic, created);
    void openTopic(topic, created);
  } else if (entry.status) {
    const existing = entry;
    const status = entry.status;
    queueMicrotask(() => {
      if (existing.listeners.has(listener) && existing.status === status) {
        listener.onStatus?.(status, { first: status === 'SUBSCRIBED', message: existing.message });
      }
    });
  }
  entry.listeners.add(listener);
  const owned = entry;
  return () => {
    owned.listeners.delete(listener);
    if (owned.listeners.size > 0 || owned.closed) return;
    owned.closed = true;
    if (topics.get(topic) === owned) topics.delete(topic);
    if (owned.retryTimer) clearTimeout(owned.retryTimer);
    removeTopicChannel(topic, owned);
  };
}

function removeTopicChannel(topic: string, entry: TopicEntry): void {
  const channel = entry.channel;
  if (!channel) return;
  entry.channel = undefined;
  const removal = Promise.resolve(getSupabaseClient().removeChannel(channel as never))
    .catch(() => undefined)
    .finally(() => { if (removals.get(topic) === removal) removals.delete(topic); });
  removals.set(topic, removal);
}

async function openTopic(topic: string, entry: TopicEntry): Promise<void> {
  const client = getSupabaseClient();
  await removals.get(topic);
  try {
    // No argument: realtime asks supabase-js for the session token (anon key for guests).
    await client.realtime.setAuth();
  } catch {
    // Join anyway; the server answers with CHANNEL_ERROR if this user may not read the topic.
  }
  if (entry.closed) return;
  let channel = client.channel(topic, { config: { private: true } }) as unknown as RealtimeChannelLike;
  for (const event of TOPIC_EVENTS) {
    channel = channel.on('broadcast', { event }, message => {
      if (entry.closed || entry.channel !== channel) return;
      for (const listener of Array.from(entry.listeners)) listener.onMessage(message.event ?? event, message.payload);
    });
  }
  entry.channel = channel;
  channel.subscribe((status, error) => {
    if (entry.closed || entry.channel !== channel) return;
    if (status !== 'SUBSCRIBED' && status !== 'CHANNEL_ERROR' && status !== 'TIMED_OUT' && status !== 'CLOSED') return;
    const first = status === 'SUBSCRIBED' && !entry.subscribedOnce && !entry.status;
    entry.status = status;
    entry.message = error?.message;
    if (status === 'SUBSCRIBED') {
      entry.subscribedOnce = true;
      entry.retryDelayMs = TOPIC_RETRY_MS;
    } else if (status === 'CLOSED') {
      // The SDK retries errors and timeouts, but a closed channel needs replacing.
      removeTopicChannel(topic, entry);
      entry.retryTimer = setTimeout(() => {
        entry.retryTimer = undefined;
        void openTopic(topic, entry);
      }, entry.retryDelayMs);
      entry.retryDelayMs = Math.min(entry.retryDelayMs * 2, TOPIC_MAX_RETRY_MS);
    }
    for (const listener of Array.from(entry.listeners)) listener.onStatus?.(status, { first, message: entry.message });
  });
}

/** Test hook: forget every shared channel. */
export function resetMatchFeedTopicsForTests(): void {
  for (const entry of topics.values()) {
    entry.closed = true;
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
  }
  topics.clear();
  removals.clear();
}

// ---------------------------------------------------------------------------
// The feed client
// ---------------------------------------------------------------------------

export type MatchFeedUpdateCause = 'load' | 'message';

export interface MatchFeedOptions {
  matchId: string;
  /** Full read of the match (liveMatchApi.get). */
  load: (matchId: string) => Promise<CloudLiveMatch | null>;
  /** Every new match value: after a full load, and after each message that changed it. */
  onUpdate: (match: CloudLiveMatch | null, cause: MatchFeedUpdateCause) => void;
  /** A full load failed. The last value stays; the next trigger retries. */
  onLoadError?: (cause: unknown) => void;
  /** Realtime connection health, for an "updates interrupted" notice. */
  onConnectionChange?: (connected: boolean, message?: string) => void;
  /** Coalesces reloads requested by messages (match changes, gaps, new batters). */
  resyncDebounceMs?: number;
  /** How long to wait for missing events after a snapshot runs ahead, before reloading. */
  eventsGraceMs?: number;
  /** Foreground notifications; defaults to React Native AppState. */
  subscribeForeground?: (onForeground: () => void) => () => void;
}

export interface MatchFeed {
  /** Full reload now (pull to refresh, Retry). */
  resync: () => void;
  close: () => void;
}

export const MATCH_FEED_DEFAULTS = { resyncDebounceMs: 300, eventsGraceMs: 1500, initialJoinWaitMs: 2000 } as const;

function appStateForeground(onForeground: () => void): () => void {
  const subscription = AppState.addEventListener('change', state => { if (state === 'active') onForeground(); });
  return () => subscription.remove();
}

/**
 * Loads a match once and keeps it current from its broadcast topic.
 *
 * Messages that arrive while a full load is in flight are applied to the
 * current value and kept; once the load lands they are re-applied on top of
 * it (duplicates are ignored), so nothing received during a reload is lost.
 */
export function createMatchFeed(options: MatchFeedOptions): MatchFeed {
  const { matchId, load, onUpdate, onLoadError, onConnectionChange } = options;
  const resyncDebounceMs = options.resyncDebounceMs ?? MATCH_FEED_DEFAULTS.resyncDebounceMs;
  const eventsGraceMs = options.eventsGraceMs ?? MATCH_FEED_DEFAULTS.eventsGraceMs;

  let closed = false;
  /** undefined: not loaded yet; null: the match does not exist or is not readable. */
  let state: MatchFeedState | null | undefined;
  let loading = false;
  let loadAgain = false;
  let receivedDuringLoad: MatchFeedMessage[] = [];
  let initialLoadTimer: ReturnType<typeof setTimeout> | undefined;
  let resyncTimer: ReturnType<typeof setTimeout> | undefined;
  let behindTimer: ReturnType<typeof setTimeout> | undefined;
  let connected: boolean | undefined;

  const clearTimers = () => {
    if (initialLoadTimer) clearTimeout(initialLoadTimer);
    if (resyncTimer) clearTimeout(resyncTimer);
    if (behindTimer) clearTimeout(behindTimer);
    resyncTimer = undefined;
    behindTimer = undefined;
  };

  const runLoad = () => {
    if (closed) return;
    if (initialLoadTimer) { clearTimeout(initialLoadTimer); initialLoadTimer = undefined; }
    if (resyncTimer) { clearTimeout(resyncTimer); resyncTimer = undefined; }
    if (loading) { loadAgain = true; return; }
    loading = true;
    receivedDuringLoad = [];
    load(matchId).then(raw => {
      if (closed) return;
      loading = false;
      state = raw ? feedStateFromMatch(raw) : null;
      const replay = receivedDuringLoad;
      receivedDuringLoad = [];
      const reasons: MatchFeedResyncReason[] = [];
      if (state) {
        const applied = applyMatchFeedMessages(state, replay);
        state = applied.state;
        reasons.push(...applied.resync);
      }
      onUpdate(state ? state.match : null, 'load');
      if (loadAgain) { loadAgain = false; runLoad(); return; }
      if (reasons.length) scheduleResync();
      checkBehind();
    }, cause => {
      if (closed) return;
      loading = false;
      receivedDuringLoad = [];
      onLoadError?.(cause);
      if (loadAgain) { loadAgain = false; runLoad(); }
    });
  };

  const scheduleResync = (delay = resyncDebounceMs) => {
    if (closed) return;
    if (delay <= 0) { runLoad(); return; }
    if (resyncTimer) return;
    resyncTimer = setTimeout(() => { resyncTimer = undefined; runLoad(); }, delay);
  };

  const checkBehind = () => {
    if (!state || !eventsBehind(state)) {
      if (behindTimer) { clearTimeout(behindTimer); behindTimer = undefined; }
      return;
    }
    if (behindTimer) return;
    behindTimer = setTimeout(() => {
      behindTimer = undefined;
      if (state && eventsBehind(state)) runLoad();
    }, eventsGraceMs);
  };

  const receive = (event: string, payload: unknown) => {
    if (closed) return;
    const message = parseMatchFeedMessage(event, payload);
    if (!message) { scheduleResync(); return; }
    if (message.data.matchId !== matchId) return;
    if (loading) receivedDuringLoad.push(message);
    if (!state) return;
    const result = applyMatchFeedMessage(state, message);
    state = result.state;
    if (result.changed) onUpdate(state.match, 'message');
    if (result.resync) scheduleResync();
    checkBehind();
  };

  const setConnected = (next: boolean, message?: string) => {
    if (connected === next && next) return;
    connected = next;
    onConnectionChange?.(next, message);
  };

  const unfollow = followTopic(matchFeedTopic(matchId), {
    onMessage: receive,
    onStatus: (status, detail) => {
      if (closed) return;
      if (status === 'SUBSCRIBED') {
        setConnected(true);
        // Joining before the initial read closes the gap between the read and the subscription.
        runLoad();
      } else {
        setConnected(false, detail.message ?? 'Live updates are temporarily unavailable');
        if (initialLoadTimer) runLoad();
      }
    },
  });
  // A missing Realtime connection must not keep the scorecard loading indefinitely.
  initialLoadTimer = setTimeout(runLoad, MATCH_FEED_DEFAULTS.initialJoinWaitMs);
  const stopForeground = (options.subscribeForeground ?? appStateForeground)(() => runLoad());

  return {
    resync: () => runLoad(),
    close: () => {
      if (closed) return;
      closed = true;
      clearTimers();
      unfollow();
      stopForeground();
    },
  };
}

// ---------------------------------------------------------------------------
// Following many matches (list screens)
// ---------------------------------------------------------------------------

export const MATCH_CARD_FOLLOW_DEFAULTS = { maxChannels: 20, pollMs: 30_000 } as const;

export interface FollowMatchCardsHandlers {
  /** A parsed message for one followed match. */
  onMessage: (matchId: string, message: MatchFeedMessage) => void;
  /** Refresh one match from the database: polling beyond the channel cap, rejoins, unreadable messages. */
  onRefresh: (matchId: string) => void;
}

/**
 * Keeps cards fresh for the listed matches: the first `maxChannels` follow their
 * per-match topic; the rest are refreshed every `pollMs` instead, so a long list
 * never opens an unbounded number of channels.
 */
export function followMatchCards(
  matchIds: readonly string[],
  handlers: FollowMatchCardsHandlers,
  options: { maxChannels?: number; pollMs?: number } = {},
): () => void {
  const maxChannels = options.maxChannels ?? MATCH_CARD_FOLLOW_DEFAULTS.maxChannels;
  const pollMs = options.pollMs ?? MATCH_CARD_FOLLOW_DEFAULTS.pollMs;
  const unique = Array.from(new Set(matchIds));
  const followed = unique.slice(0, Math.max(0, maxChannels));
  const polled = unique.slice(followed.length);
  let closed = false;

  const stops = followed.map(matchId => followTopic(matchFeedTopic(matchId), {
    onMessage: (event, payload) => {
      if (closed) return;
      const message = parseMatchFeedMessage(event, payload);
      if (!message) { handlers.onRefresh(matchId); return; }
      if (message.data.matchId === matchId) handlers.onMessage(matchId, message);
    },
    onStatus: (status, detail) => {
      if (!closed && status === 'SUBSCRIBED' && !detail.first) handlers.onRefresh(matchId);
    },
  }));
  const timer = polled.length
    ? setInterval(() => { if (!closed) polled.forEach(matchId => handlers.onRefresh(matchId)); }, pollMs)
    : undefined;

  return () => {
    closed = true;
    if (timer) clearInterval(timer);
    stops.forEach(stop => stop());
  };
}
