import { pushSnapshot, type SpoilerGuardState } from '@/lib/streaming/spoilerGuard';

/**
 * Buffers a keyed score snapshot (cricket ScoreBugSnapshot, RacquetScoreSnapshot
 * or any `{ key }` value) unless it shows the same as the newest one already
 * buffered or shown. An undo that returns to an earlier score has a key equal
 * to an older snapshot but not to the newest, so it is buffered and delayed
 * like any other change.
 */
export function pushKeyedSnapshot<T extends { key: string }>(state: SpoilerGuardState<T>, snapshot: T | undefined, now: number): SpoilerGuardState<T> {
  if (!snapshot) return state;
  const newest = state.pending.at(-1)?.value ?? state.shown;
  if (newest?.key === snapshot.key) return state;
  return pushSnapshot(state, snapshot, now);
}
