import type { PlayerRole } from '@/lib/wricket/domain/types';
import type { ImportPlayer } from './types';
import { IMPORT_ISSUE_MESSAGES, toPlayer } from './validate';

export interface PlayerFormValues { name: string; role: PlayerRole; phone: string; email: string }

export function checkPlayerForm({ role, ...values }: PlayerFormValues): { player: Omit<ImportPlayer, 'row'> } | { error: string } {
  const result = toPlayer({ ...values, skill: role, row: 0, prefilled: false });
  if (typeof result === 'string') return { error: IMPORT_ISSUE_MESSAGES[result] };
  const { row: _row, ...player } = result;
  return { player };
}

interface Registration { id: string; status: string }
interface Change { id: string; replaces_registration_id: string | null }
interface Allocation { registration_id: string; team_id: string }

/** Approved players without a team who have not already replaced someone. */
export function replacementCandidates<T extends Registration>(registrations: T[], changes: Change[], allocations: Allocation[]): T[] {
  const unavailable = new Set([
    ...allocations.map(item => item.registration_id),
    ...changes.filter(item => item.replaces_registration_id).map(item => item.id),
  ]);
  return registrations.filter(row => row.status === 'APPROVED' && !unavailable.has(row.id));
}

export type BackoutState = { kind: 'REPLACED'; byId: string } | { kind: 'VACANT'; teamId: string } | { kind: 'NO_TEAM' };
export function backoutState(registrationId: string, changes: Change[], allocations: Allocation[]): BackoutState {
  const replacement = changes.find(item => item.replaces_registration_id === registrationId);
  if (replacement) return { kind: 'REPLACED', byId: replacement.id };
  const slot = allocations.find(item => item.registration_id === registrationId);
  return slot ? { kind: 'VACANT', teamId: slot.team_id } : { kind: 'NO_TEAM' };
}
