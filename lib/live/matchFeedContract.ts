/**
 * Live score fan-out (scaling stage 1): the server publishes each change to a
 * match once, on a Supabase Realtime Broadcast topic, instead of every viewer
 * re-reading the whole match from the database on every ball.
 *
 * Lead-owned: the backend (database triggers that send these messages) and the
 * viewer (client that applies them) both import from here. Change it only
 * through the lead.
 */

/** Private broadcast topic for one match. Access follows the match's read rules. */
export function matchFeedTopic(matchId: string): string {
  return `match-feed:${matchId}`;
}

/**
 * Platform-wide topic for list screens (Live tab): only status changes of PUBLIC
 * matches (scheduled -> live -> completed), never balls, as `match` messages.
 * Lists use it to know when to reload, and follow per-match topics for scores.
 * Sent as a private topic; anon and authenticated may receive it, nobody may send.
 */
export const LIVE_MATCHES_TOPIC = 'live-matches';

/**
 * Wire format: the broadcast `payload` is exactly one of the Message objects
 * below (camelCase keys, `matchId` always present, numbers as JSON numbers).
 * Deleting an event never lowers `latestSequence` below events already sent.
 */

/** Broadcast event names on the topic. */
export const MATCH_FEED_EVENTS = {
  /** A row was added to public.match_events (ball, wicket, undo, innings change...). */
  event: 'event',
  /** A row of public.match_events was deleted. */
  eventRemoved: 'event_removed',
  /** public.match_snapshots changed: the running score. */
  snapshot: 'snapshot',
  /** public.matches changed (status, result, toss...): refetch the match once. */
  match: 'match',
} as const;

/** One public.match_events row, as clients read it today (snake_case, like the table). */
export interface MatchFeedEventRow {
  id: string;
  match_id: string;
  sequence: number;
  kind: string;
  payload: Record<string, unknown>;
  created_at: string;
  client_event_id?: string | null;
}

export interface MatchFeedEventMessage { matchId: string; event: MatchFeedEventRow }
export interface MatchFeedEventRemovedMessage { matchId: string; id: string; sequence: number }
export interface MatchFeedSnapshotMessage {
  matchId: string;
  inningsId: string | null;
  runs: number;
  wickets: number;
  legalBalls: number;
  latestSequence: number;
  updatedAt: string;
}
export interface MatchFeedMatchMessage { matchId: string; status: string; updatedAt: string }

/**
 * Rollout switch for the broadcast path. Off unless the build sets
 * EXPO_PUBLIC_LIVE_BROADCAST=true; with it off, clients keep today's
 * postgres_changes subscriptions exactly as before. Spell out the env var
 * literally: Expo only inlines literal references.
 */
export function isLiveBroadcastEnabled(
  env: Record<string, string | undefined> = { EXPO_PUBLIC_LIVE_BROADCAST: process.env.EXPO_PUBLIC_LIVE_BROADCAST },
): boolean {
  return env.EXPO_PUBLIC_LIVE_BROADCAST === 'true';
}
