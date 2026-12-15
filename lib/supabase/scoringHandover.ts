/**
 * Scoring hand-over between devices: reading the server's refusals
 * (supabase/migrations/20261215120000_scoring_handover.sql) and the copy the
 * scoring screen shows. Pure, so it is tested without a device.
 */

/** Why this device cannot score right now. */
export type ScoringLeaseBlock =
  /** Another device holds the match. It frees up at expiresAt unless that device keeps scoring. */
  | { kind: 'HELD'; holderName?: string; sameAccount: boolean; expiresAt?: string; lastActiveAt?: string }
  /** Scoring moved to another device after this one; this device's local copy is out of date. */
  | { kind: 'MOVED'; holderName?: string; takenOverAt?: string };

export class ScoringLeaseBlockedError extends Error {
  constructor(readonly block: ScoringLeaseBlock, message: string) {
    super(message);
    this.name = 'ScoringLeaseBlockedError';
  }
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** The block described by a Supabase/PostgREST error, if it is a lease refusal. */
export function scoringLeaseBlockFrom(cause: unknown): ScoringLeaseBlock | null {
  if (cause instanceof ScoringLeaseBlockedError) return cause.block;
  if (!cause || typeof cause !== 'object') return null;
  const error = cause as { hint?: unknown; details?: unknown; detail?: unknown; message?: unknown };
  const hint = text(error.hint);
  const message = text(error.message) ?? '';
  const kind = hint === 'SCORING_MOVED' || /scoring moved to another device/i.test(message) ? 'MOVED'
    : hint === 'SCORING_HELD' || /another scorer currently holds/i.test(message) ? 'HELD'
      : null;
  if (!kind) return null;
  let detail: Record<string, unknown> = {};
  try {
    const raw = text(error.details) ?? text(error.detail);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch {
    // An older server sends no detail: the block still applies, without names or times.
  }
  if (kind === 'MOVED') return { kind, holderName: text(detail.holderName), takenOverAt: text(detail.takenOverAt) };
  return {
    kind,
    holderName: text(detail.holderName),
    sameAccount: detail.sameAccount === true,
    expiresAt: text(detail.expiresAt),
    lastActiveAt: text(detail.lastActiveAt),
  };
}

/** Whole seconds until a HELD lease frees up (0 when it already has, or the time is unknown). */
export function secondsUntilFree(block: ScoringLeaseBlock, now: number): number {
  if (block.kind !== 'HELD' || !block.expiresAt) return 0;
  const at = Date.parse(block.expiresAt);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : 0;
}

/** 80 -> "1:20". */
export function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

function ago(iso: string | undefined, now: number): string | undefined {
  if (!iso) return undefined;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return undefined;
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min ago` : 'over an hour ago';
}

export interface HandoverCopy {
  title: string;
  body: string;
  /** Extra line, e.g. the countdown or unsent deliveries. */
  note?: string;
  takeOverLabel: string;
  confirmTitle: string;
  confirmBody: string;
}

/**
 * What the blocked device shows. `pendingHere` is the number of deliveries on
 * this device that never reached the server (discarded if it takes over).
 */
export function handoverCopy(block: ScoringLeaseBlock, now: number, pendingHere: number): HandoverCopy {
  const unsent = pendingHere > 0
    ? `${pendingHere} ${pendingHere === 1 ? 'delivery' : 'deliveries'} on this phone never reached the server and will be discarded.`
    : undefined;
  if (block.kind === 'MOVED') {
    const who = block.holderName ? ` (${block.holderName})` : '';
    return {
      title: 'Scoring moved to another device',
      body: `Someone${who} has scored this match on another device since this phone last scored. This phone's copy is out of date.`,
      note: unsent,
      takeOverLabel: 'Resume scoring here',
      confirmTitle: 'Resume scoring on this phone?',
      confirmBody: [
        'The other device will stop scoring. This phone will reload the match from the server first.',
        unsent,
      ].filter(Boolean).join(' '),
    };
  }
  const holder = block.sameAccount ? 'your account on another device' : block.holderName ?? 'another scorer';
  const remaining = secondsUntilFree(block, now);
  const lastActive = ago(block.lastActiveAt, now);
  return {
    title: 'Scoring is open on another device',
    body: `This match is being scored by ${holder}${lastActive ? `, last active ${lastActive}` : ''}.`,
    note: remaining > 0
      ? `If that device stops scoring, you can start here in ${formatCountdown(remaining)}.`
      : 'That device has gone quiet. Try again to start scoring here.',
    takeOverLabel: 'Take over scoring',
    confirmTitle: 'Take over scoring?',
    confirmBody: 'The other device will stop scoring straight away. Any deliveries it recorded offline and has not sent yet will not be included.',
  };
}

/** Text for leaving the scoring screen with deliveries not yet on the server. */
export function leaveWithUnsentMessage(pending: number): string {
  if (pending <= 0) return 'Your recorded deliveries are saved and you can return from the Live tab.';
  const count = `${pending} ${pending === 1 ? 'delivery has' : 'deliveries have'}`;
  return `${count} not reached the server yet. Keep this phone online until they are sent before scoring on another device.`;
}
