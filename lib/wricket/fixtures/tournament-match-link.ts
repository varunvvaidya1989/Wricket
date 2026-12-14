import type { FixtureMatch } from './types';

/**
 * Decides where a match started from a tournament belongs, so every counted
 * tournament match has a fixture row. Standings, the winning bracket and the
 * fixture list are all built from fixture rows; a match without one is
 * invisible to them once the tournament has a schedule.
 */
export type TournamentMatchLink =
  /** An unstarted fixture already pairs these teams: start that one. */
  | { kind: 'EXISTING_FIXTURE'; fixtureId: string; canonicalMatchId: string }
  /** Add a new group fixture, optionally adding unassigned teams to the group first. */
  | { kind: 'ADD_GROUP_FIXTURE'; stageId: string; groupId: string; round: number; addTeamIds: string[] }
  /** No schedule yet: the tournament points table counts every tournament match. */
  | { kind: 'STANDALONE' }
  | { kind: 'BLOCKED'; reason: string };

export interface LinkSetup {
  stages: readonly { id: string; type: string; config?: { manual?: boolean } | null }[];
  groups: readonly { id: string; stage_id: string; name: string; team_ids: readonly string[] }[];
  matches: readonly FixtureMatch[];
}

const samePair = (match: FixtureMatch, teamA: string, teamB: string) =>
  (match.teamA === teamA && match.teamB === teamB) || (match.teamA === teamB && match.teamB === teamA);

/** The first round in which neither team already has a fixture in this stage. */
export function nextFreeRound(matches: readonly FixtureMatch[], stageId: string, teamA: string, teamB: string): number {
  const busy = new Set(matches
    .filter(match => match.stageId === stageId && [match.teamA, match.teamB].some(id => id === teamA || id === teamB))
    .map(match => match.round));
  let round = 1;
  while (busy.has(round)) round += 1;
  return round;
}

export function planTournamentMatch(
  setup: LinkSetup,
  teamA: string,
  teamB: string,
  teamName: (id: string) => string = () => 'This team',
): TournamentMatchLink {
  if (!teamA || !teamB || teamA === teamB) return { kind: 'BLOCKED', reason: 'Choose two different teams.' };

  const pairFixtures = setup.matches.filter(match => samePair(match, teamA, teamB));
  const waiting = pairFixtures
    .filter(match => match.status === 'SCHEDULED' && match.canonicalMatchId)
    .sort((a, b) => a.round - b.round)[0];
  if (waiting) return { kind: 'EXISTING_FIXTURE', fixtureId: waiting.id, canonicalMatchId: waiting.canonicalMatchId! };
  if (pairFixtures.some(match => match.status === 'LIVE')) {
    return { kind: 'BLOCKED', reason: 'These teams are already playing a live tournament match. Open it from the Matches tab.' };
  }

  if (setup.stages.length === 0) return { kind: 'STANDALONE' };

  const groupStage = setup.stages.find(stage => stage.type === 'GROUP');
  const knockoutStage = setup.stages.find(stage => stage.type === 'KNOCKOUT');
  const knockoutHasFixtures = Boolean(knockoutStage && setup.matches.some(match => match.stageId === knockoutStage.id));
  const notInSchedule = 'This pairing is not in the knockout schedule. Add it as a knockout fixture in Schedule, or score it outside the tournament as a friendly.';

  if (!groupStage || knockoutHasFixtures) return { kind: 'BLOCKED', reason: notInSchedule };

  const groups = setup.groups.filter(group => group.stage_id === groupStage.id);
  const groupA = groups.find(group => group.team_ids.includes(teamA));
  const groupB = groups.find(group => group.team_ids.includes(teamB));
  const round = (groupId: string, addTeamIds: string[] = []): TournamentMatchLink => ({
    kind: 'ADD_GROUP_FIXTURE', stageId: groupStage.id, groupId, addTeamIds,
    round: nextFreeRound(setup.matches, groupStage.id, teamA, teamB),
  });

  if (groupA && groupB && groupA.id === groupB.id) return round(groupA.id);
  if (groupA && groupB) {
    return { kind: 'BLOCKED', reason: `${teamName(teamA)} (${groupA.name}) and ${teamName(teamB)} (${groupB.name}) are in different groups. Group tables only count matches inside a group, so add it as a knockout fixture in Schedule, or score it outside the tournament as a friendly.` };
  }
  // A single-group (league) manual schedule simply grows to include new teams.
  if (groups.length === 1 && groupStage.config?.manual) {
    return round(groups[0].id, [teamA, teamB].filter(id => !groups[0].team_ids.includes(id)));
  }
  const missing = [teamA, teamB].filter(id => !groups.some(group => group.team_ids.includes(id)));
  if (groups.length === 0) return { kind: 'BLOCKED', reason: 'Create a group in Schedule before starting group matches.' };
  return { kind: 'BLOCKED', reason: `Add ${missing.map(teamName).join(' and ')} to a group in Schedule first.` };
}
