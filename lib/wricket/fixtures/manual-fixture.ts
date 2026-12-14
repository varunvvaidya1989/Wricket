import type { FixtureMatch } from './types';

export interface ManualPairing {
  stageId: string; groupId?: string; teamAId: string; teamBId: string; round: number; roundName?: string;
}

export function manualFixtureError(input: ManualPairing, eligibleTeamIds: readonly string[], matches: readonly FixtureMatch[], editingId?: string): string | undefined {
  const editing = editingId ? matches.find(match => match.id === editingId) : undefined;
  if (editingId && (!editing || editing.status !== 'SCHEDULED')) return 'Only an unstarted fixture can be edited.';
  if (!input.teamAId || !input.teamBId) return 'Choose both teams.';
  if (input.teamAId === input.teamBId) return 'Select two different teams.';
  if (![input.teamAId, input.teamBId].every(id => eligibleTeamIds.includes(id))) return 'Both teams must belong to this tournament and the selected group.';
  if (!Number.isSafeInteger(input.round) || input.round < 1) return 'Round must be a whole number greater than zero.';
  const sameRound = matches.filter(match => match.id !== editingId && match.stageId === input.stageId && match.round === input.round);
  if (sameRound.some(match => [match.teamA, match.teamB].some(id => id === input.teamAId || id === input.teamBId))) return 'A selected team already has a fixture in this round.';
  if (input.roundName && matches.some(match => match.id !== editingId && match.stageId === input.stageId &&
    ((match.round === input.round && match.roundId !== input.roundName) || (match.roundId === input.roundName && match.round !== input.round)))) return 'Use one round order for each knockout round name.';
  return undefined;
}

export interface GroupDraft { id?: string; stageId: string; name: string; teamIds: readonly string[] }

/** Validates adding or editing a group in a manual group stage. */
export function manualGroupError(
  draft: GroupDraft,
  groups: readonly { id: string; stage_id: string; name: string; team_ids: readonly string[] }[],
  matches: readonly FixtureMatch[],
): string | undefined {
  const name = draft.name.trim();
  if (!name) return 'Enter a group name.';
  if (new Set(draft.teamIds).size < 2) return 'Select at least two teams for the group.';
  const others = groups.filter(group => group.stage_id === draft.stageId && group.id !== draft.id);
  if (others.some(group => group.name.trim().toLowerCase() === name.toLowerCase())) return 'Another group already uses this name.';
  if (others.some(group => group.team_ids.some(id => draft.teamIds.includes(id)))) return 'A team can only belong to one group in this stage.';
  if (draft.id) {
    const removed = groups.find(group => group.id === draft.id)?.team_ids.filter(id => !draft.teamIds.includes(id)) ?? [];
    if (matches.some(match => match.groupId === draft.id && removed.some(id => id === match.teamA || id === match.teamB))) {
      return 'A team with fixtures in this group cannot be removed. Delete its unstarted fixtures first.';
    }
  }
  return undefined;
}
