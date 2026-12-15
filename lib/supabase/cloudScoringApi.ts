import type { ScoringTransaction } from '@/lib/wricket/db/scoringTransaction';
import AsyncStorage from '@react-native-async-storage/async-storage';

import { getSupabaseClient } from './client';
import {
  discardPendingScoringEvents,
  enqueueScoringEvent,
  listPendingScoringEvents,
  markScoringEventFailed,
  markScoringEventSent,
} from '@/lib/wricket/db/scoringEventOutbox';
import type { PendingScoringEvent } from '@/lib/wricket/db/scoringEventOutbox';
import { getTeam } from '@/lib/wricket/db/repo';
import { fixturesApi } from './fixturesApi';
import { hydrateScoringMatch } from './scoringHydration';
import { ScoringLeaseBlockedError, scoringLeaseBlockFrom, type ScoringLeaseBlock } from './scoringHandover';

const DEVICE_ID_KEY = 'wricket.scoring-device-id';
const activeFlushes = new Map<string, Promise<void>>();
const requestedFlushes = new Set<string>();
const activeLeaseRequests = new Map<string, Promise<{ lease_token: string }>>();
/** The lease token this device holds per match, for release. */
const heldLeaseTokens = new Map<string, string>();
const syncStates = new Map<string, CloudScoringSyncState>();
const syncListeners = new Map<string, Set<(state: CloudScoringSyncState) => void>>();

export interface CloudScoringSyncState {
  status: 'PENDING' | 'SYNCING' | 'LIVE' | 'ERROR';
  pending: number;
  error?: string;
  /** Set when uploads stopped because another device holds or took the match. */
  block?: ScoringLeaseBlock;
}

export interface CloudBallPayload extends Record<string, unknown> {
  innings_id: string;
  over_no: number;
  ball_in_over: number;
  legal_ball_in_over: number;
  striker_id: string;
  non_striker_id: string;
  bowler_id: string;
  runs_bat: number;
  runs_extra: number;
  extra_kind: string | null;
  rotate_strike?: boolean;
  is_legal: boolean;
  is_wicket: boolean;
  dismissal_kind?: string;
  out_player_id?: string;
  fielder_id?: string;
  assistant_fielder_id?: string;
}

export function isScoringAccessDenied(message?: string): boolean {
  return Boolean(message && /not authori[sz]ed|another scorer|moved to another device|permission denied|scoring access/i.test(message));
}

async function acquireScoringLease(matchId: string): Promise<{ lease_token: string }> {
  const existing = activeLeaseRequests.get(matchId);
  if (existing) return existing;
  const request = (async () => {
    const deviceId = await getDeviceId();
    const { data, error } = await getSupabaseClient().rpc('acquire_scoring_lease', { p_match_id: matchId, p_device_id: deviceId });
    if (error) {
      heldLeaseTokens.delete(matchId);
      const block = scoringLeaseBlockFrom(error);
      // An authoritative refusal also ends offline scoring on this device, so it
      // cannot keep scoring offline while another device holds the match.
      if (block || isScoringAccessDenied(describeSupabaseError(error))) {
        const { data } = await getSupabaseClient().auth.getSession();
        if (data.session) await AsyncStorage.removeItem(`wricket.scoring-access:${data.session.user.id}:${matchId}`);
      }
      if (block) throw new ScoringLeaseBlockedError(block, describeSupabaseError(error));
      throw error;
    }
    const lease = data as { lease_token: string };
    heldLeaseTokens.set(matchId, lease.lease_token);
    return lease;
  })().finally(() => activeLeaseRequests.delete(matchId));
  activeLeaseRequests.set(matchId,request);
  return request;
}

/** Check the server role/lease before exposing inputs, including cold links. */
export async function ensureCloudScoringAccess(matchId: string): Promise<void> {
  const { data, error } = await getSupabaseClient().auth.getSession();
  if (error) throw error;
  if (!data.session) throw new Error('Sign in to resume scoring.');
  const key = `wricket.scoring-access:${data.session.user.id}:${matchId}`;
  try {
    await acquireScoringLease(matchId);
    await AsyncStorage.setItem(key,'1');
  } catch (cause) {
    if (cause instanceof ScoringLeaseBlockedError) throw cause;
    const message = describeSupabaseError(cause);
    // Offline scoring is available only to the same account previously
    // authorised on this device. A server denial never uses the cached grant.
    if (/network request failed|failed to fetch|fetch failed|networkerror|offline/i.test(message)
      && await AsyncStorage.getItem(key) === '1') return;
    throw new Error(message);
  }
}

export async function queueCloudBall(input: {
  clientEventId: string;
  matchId: string;
  inningsId: string;
  payload: CloudBallPayload;
}, transaction?: ScoringTransaction): Promise<void> {
  return queueCloudScoringEvent({
    ...input,
    kind: 'BALL_RECORDED',
  }, transaction);
}

export async function queueCloudScoringEvent(input: {
  clientEventId: string;
  matchId: string;
  inningsId: string;
  kind: PendingScoringEvent['kind'];
  payload: Record<string, unknown>;
}, transaction?: ScoringTransaction): Promise<void> {
  await enqueueScoringEvent({
    clientEventId: input.clientEventId,
    matchId: input.matchId,
    inningsId: input.inningsId,
    kind: input.kind,
    payload: input.payload,
  }, transaction?.db);
  if (transaction) {
    transaction.afterCommit(() => { void flushScoringEvents(input.matchId); });
    return;
  }
  const pending = await listPendingScoringEvents(input.matchId);
  setSyncState(input.matchId, { status: 'PENDING', pending: pending.length });
  void flushScoringEvents(input.matchId);
}

export function getCloudScoringSyncState(matchId: string): CloudScoringSyncState {
  return syncStates.get(matchId) ?? { status: 'LIVE', pending: 0 };
}

export function subscribeToCloudScoringSync(
  matchId: string,
  listener: (state: CloudScoringSyncState) => void,
): () => void {
  const listeners = syncListeners.get(matchId) ?? new Set();
  listeners.add(listener);
  syncListeners.set(matchId, listeners);
  listener(getCloudScoringSyncState(matchId));
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) syncListeners.delete(matchId);
  };
}

export function flushScoringEvents(matchId: string): Promise<void> {
  const existing = activeFlushes.get(matchId);
  if (existing) { requestedFlushes.add(matchId); return existing; }
  const flush = (async () => {
    do {
      requestedFlushes.delete(matchId);
      await runFlush(matchId);
    } while (requestedFlushes.has(matchId));
  })().finally(() => activeFlushes.delete(matchId));
  activeFlushes.set(matchId, flush);
  return flush;
}

async function runFlush(matchId: string): Promise<void> {
  try {
    const initiallyPending = await listPendingScoringEvents(matchId);
    if (initiallyPending.length === 0) {
      setSyncState(matchId, { status: 'LIVE', pending: 0 });
      return;
    }
    setSyncState(matchId, { status: 'SYNCING', pending: initiallyPending.length });
    const lease = await acquireScoringLease(matchId);
    const { data: match, error: matchError } = await getSupabaseClient()
      .from('matches')
      .select('current_sequence')
      .eq('id', matchId)
      .single();
    if (matchError) throw matchError;
    let expectedSequence = Number(match.current_sequence);

    while (true) {
      const pending = await listPendingScoringEvents(matchId);
      if (pending.length === 0) {
        setSyncState(matchId, { status: 'LIVE', pending: 0 });
        return;
      }
      setSyncState(matchId, { status: 'SYNCING', pending: pending.length });
      for (const [index, event] of pending.entries()) {
        const lifecycleEvent = [
          'INNINGS_CLOSED',
          'INNINGS_STARTED',
          'MATCH_COMPLETED',
          'MATCH_ABANDONED',
        ].includes(event.kind);
        const payload = await normalizeLifecyclePayload(event);
        const { data, error } = await getSupabaseClient().rpc(
          lifecycleEvent ? 'append_match_lifecycle_event' : 'append_match_event',
          {
            p_match_id: matchId,
            p_client_event_id: event.clientEventId,
            p_expected_sequence: expectedSequence,
            p_lease_token: lease.lease_token,
            p_kind: event.kind,
            p_payload: payload,
          },
        );
        if (error) {
          await markScoringEventFailed(event.clientEventId, error);
          const message = describeSupabaseError(error);
          console.error('[Wricket scoring sync]', {
            matchId,
            eventKind: event.kind,
            clientEventId: event.clientEventId,
            message,
            code: error.code,
            details: error.details,
            hint: error.hint,
          });
          throw new Error(`${event.kind}: ${message}`);
        }
        if (!data.duplicate) expectedSequence = Number(data.sequence);
        await markScoringEventSent(event.clientEventId);
        if (event.kind === 'MATCH_COMPLETED') {
          // Advancement is idempotent. Run it at the authoritative completion
          // boundary instead of depending on an organiser opening the fixture screen.
          void advanceCompletedTournament(matchId);
        }
        setSyncState(matchId, {
          status: 'SYNCING',
          pending: Math.max(0, pending.length - index - 1),
        });
      }
    }
  } catch (cause) {
    // The durable outbox is intentionally retained for the next reconnect/app resume.
    const pending = await listPendingScoringEvents(matchId);
    setSyncState(matchId, {
      status: 'ERROR',
      pending: pending.length,
      error: describeSupabaseError(cause),
      block: scoringLeaseBlockFrom(cause) ?? undefined,
    });
  }
}

/**
 * Keeps this device's lease alive while the scoring screen is open, so another
 * device sees the match as busy. Returns the block if this device lost the
 * match; network problems are ignored (the lease simply runs out).
 */
export async function renewScoringLease(matchId: string): Promise<ScoringLeaseBlock | null> {
  try {
    await acquireScoringLease(matchId);
    return null;
  } catch (cause) {
    const block = scoringLeaseBlockFrom(cause);
    if (block) {
      const pending = await listPendingScoringEvents(matchId);
      setSyncState(matchId, { status: 'ERROR', pending: pending.length, error: describeSupabaseError(cause), block });
    }
    return block;
  }
}

/**
 * Frees the match for another device when this one leaves scoring. Only when
 * every delivery has reached the server: otherwise the lease is kept so the
 * unsent deliveries can still upload. Returns how many are still unsent.
 */
export async function releaseScoringLease(matchId: string): Promise<{ released: boolean; pending: number }> {
  const pending = (await listPendingScoringEvents(matchId)).length;
  const token = heldLeaseTokens.get(matchId);
  if (pending > 0 || !token || activeFlushes.has(matchId)) return { released: false, pending };
  heldLeaseTokens.delete(matchId);
  try {
    const { data, error } = await getSupabaseClient().rpc('release_scoring_lease', { p_match_id: matchId, p_lease_token: token });
    return { released: !error && data === true, pending };
  } catch {
    // The lease runs out on its own within two minutes.
    return { released: false, pending };
  }
}

/** Deliveries on this device not yet on the server. */
export async function countUnsentScoringEvents(matchId: string): Promise<number> {
  return (await listPendingScoringEvents(matchId)).length;
}

/**
 * Moves scoring to this device. Its own unsent deliveries are discarded (they
 * were recorded on an out-of-date copy) and the match is reloaded from the
 * server before scoring continues. Safe to retry if the reload fails.
 */
export async function takeOverScoring(matchId: string): Promise<{ previousHolderName?: string; discarded: number }> {
  const { data: session, error: sessionError } = await getSupabaseClient().auth.getSession();
  if (sessionError) throw sessionError;
  if (!session.session) throw new Error('Sign in to take over scoring.');
  const deviceId = await getDeviceId();
  const { data, error } = await getSupabaseClient().rpc('take_over_scoring_lease', { p_match_id: matchId, p_device_id: deviceId });
  if (error) throw new Error(describeSupabaseError(error));
  const lease = data as { lease_token: string; previous_holder_name?: string | null };
  heldLeaseTokens.set(matchId, lease.lease_token);
  await AsyncStorage.setItem(`wricket.scoring-access:${session.session.user.id}:${matchId}`, '1');
  const discarded = await discardPendingScoringEvents(matchId);
  await hydrateScoringMatch(matchId);
  setSyncState(matchId, { status: 'LIVE', pending: 0 });
  return { previousHolderName: lease.previous_holder_name ?? undefined, discarded };
}

async function advanceCompletedTournament(matchId: string): Promise<void> {
  try {
    const { data, error } = await getSupabaseClient().from('matches')
      .select('tournament_id').eq('id', matchId).single();
    if (error) throw error;
    if (data.tournament_id) await fixturesApi.advanceTournamentIfReady(data.tournament_id);
  } catch (cause) {
    // Match completion remains authoritative. Owners get another idempotent
    // advancement attempt from tournament Realtime/focus if this caller lacks permission.
    console.warn('[Wricket fixture advancement]', describeSupabaseError(cause));
  }
}

function describeSupabaseError(cause: unknown): string {
  const error = cause as { message?: unknown } | null;
  const message = typeof error?.message === 'string' ? error.message : String(cause);
  if (/network request failed|failed to fetch|fetch failed|networkerror|offline/i.test(message)) {
    return 'Offline. Updates are saved on this device.';
  }
  return message;
}

async function normalizeLifecyclePayload(
  event: PendingScoringEvent,
): Promise<Record<string, unknown>> {
  if (event.kind !== 'INNINGS_STARTED' && event.kind !== 'MATCH_COMPLETED') {
    return event.payload;
  }

  const cloudTeamId = async (value: unknown): Promise<unknown> => {
    if (typeof value !== 'string') return value;
    const team = await getTeam(value);
    return team?.cloudId ?? value;
  };

  if (event.kind === 'INNINGS_STARTED') {
    return {
      ...event.payload,
      batting_team_id: await cloudTeamId(event.payload.batting_team_id),
      bowling_team_id: await cloudTeamId(event.payload.bowling_team_id),
    };
  }

  const result = event.payload.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return event.payload;
  const typedResult = result as Record<string, unknown>;
  return {
    ...event.payload,
    result: {
      ...typedResult,
      winnerTeamId: await cloudTeamId(typedResult.winnerTeamId),
    },
  };
}

function setSyncState(matchId: string, state: CloudScoringSyncState): void {
  syncStates.set(matchId, state);
  syncListeners.get(matchId)?.forEach(listener => listener(state));
}

async function getDeviceId(): Promise<string> {
  const existing = await AsyncStorage.getItem(DEVICE_ID_KEY);
  if (existing) return existing;
  const id = `device-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  await AsyncStorage.setItem(DEVICE_ID_KEY, id);
  return id;
}
