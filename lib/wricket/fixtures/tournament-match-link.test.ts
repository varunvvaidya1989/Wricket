import { describe, expect, it } from 'vitest';

import { nextFreeRound, planTournamentMatch, type LinkSetup } from './tournament-match-link';
import type { FixtureMatch } from './types';

const fixture = (overrides: Partial<FixtureMatch>): FixtureMatch => ({
  id: 'f1', stageId: 'group', teamA: 'a', teamB: 'b', round: 1, leg: 1, status: 'SCHEDULED', canonicalMatchId: 'm1', ...overrides,
});
const groupStage = { id: 'group', type: 'GROUP', config: { manual: true } };
const names: Record<string, string> = { a: 'Alpha', b: 'Bravo', c: 'Charlie', d: 'Delta' };
const name = (id: string) => names[id];

describe('planTournamentMatch', () => {
  it('rejects a match without two different teams', () => {
    expect(planTournamentMatch({ stages: [], groups: [], matches: [] }, 'a', 'a').kind).toBe('BLOCKED');
  });

  it('keeps a match standalone when the tournament has no schedule', () => {
    expect(planTournamentMatch({ stages: [], groups: [], matches: [] }, 'a', 'b')).toEqual({ kind: 'STANDALONE' });
  });

  it('starts the earliest unstarted fixture for the same pairing in either order', () => {
    const setup: LinkSetup = { stages: [groupStage], groups: [], matches: [
      fixture({ id: 'late', round: 3, canonicalMatchId: 'm3' }),
      fixture({ id: 'early', teamA: 'b', teamB: 'a', round: 2, canonicalMatchId: 'm2' }),
      fixture({ id: 'done', round: 1, status: 'COMPLETED' }),
    ] };
    expect(planTournamentMatch(setup, 'a', 'b')).toEqual({ kind: 'EXISTING_FIXTURE', fixtureId: 'early', canonicalMatchId: 'm2' });
  });

  it('links to a scheduled knockout fixture', () => {
    const setup: LinkSetup = { stages: [{ id: 'ko', type: 'KNOCKOUT' }], groups: [], matches: [
      fixture({ id: 'final', stageId: 'ko', teamA: 'c', teamB: 'd', canonicalMatchId: 'mf' }),
    ] };
    expect(planTournamentMatch(setup, 'd', 'c')).toMatchObject({ kind: 'EXISTING_FIXTURE', fixtureId: 'final' });
  });

  it('blocks a second match while the pairing is live', () => {
    const setup: LinkSetup = { stages: [groupStage], groups: [], matches: [fixture({ status: 'LIVE' })] };
    expect(planTournamentMatch(setup, 'a', 'b').kind).toBe('BLOCKED');
  });

  it('adds a group fixture in the first round both teams are free', () => {
    const setup: LinkSetup = {
      stages: [groupStage],
      groups: [{ id: 'g1', stage_id: 'group', name: 'Group A', team_ids: ['a', 'b', 'c'] }],
      matches: [fixture({ teamB: 'c', round: 1, status: 'COMPLETED' }), fixture({ id: 'f2', teamA: 'b', teamB: 'c', round: 2, status: 'COMPLETED' })],
    };
    expect(planTournamentMatch(setup, 'a', 'b')).toEqual({ kind: 'ADD_GROUP_FIXTURE', stageId: 'group', groupId: 'g1', round: 3, addTeamIds: [] });
  });

  it('adds new teams to a single manual league group', () => {
    const setup: LinkSetup = { stages: [groupStage], groups: [{ id: 'g1', stage_id: 'group', name: 'League', team_ids: ['a', 'b'] }], matches: [] };
    expect(planTournamentMatch(setup, 'a', 'd')).toMatchObject({ kind: 'ADD_GROUP_FIXTURE', groupId: 'g1', addTeamIds: ['d'] });
  });

  it('explains when teams are in different groups', () => {
    const setup: LinkSetup = { stages: [groupStage], groups: [
      { id: 'g1', stage_id: 'group', name: 'Group A', team_ids: ['a', 'b'] },
      { id: 'g2', stage_id: 'group', name: 'Group B', team_ids: ['c', 'd'] },
    ], matches: [] };
    const plan = planTournamentMatch(setup, 'a', 'c', name);
    expect(plan.kind).toBe('BLOCKED');
    expect(plan.kind === 'BLOCKED' && plan.reason).toContain('Alpha (Group A) and Charlie (Group B)');
  });

  it('names an ungrouped team when several groups exist', () => {
    const setup: LinkSetup = { stages: [groupStage], groups: [
      { id: 'g1', stage_id: 'group', name: 'Group A', team_ids: ['a', 'b'] },
      { id: 'g2', stage_id: 'group', name: 'Group B', team_ids: ['c'] },
    ], matches: [] };
    const plan = planTournamentMatch(setup, 'a', 'd', name);
    expect(plan.kind === 'BLOCKED' && plan.reason).toBe('Add Delta to a group in Schedule first.');
  });

  it('does not grow a generated group stage', () => {
    const setup: LinkSetup = { stages: [{ ...groupStage, config: { manual: false } }], groups: [{ id: 'g1', stage_id: 'group', name: 'Group A', team_ids: ['a', 'b'] }], matches: [] };
    expect(planTournamentMatch(setup, 'a', 'd').kind).toBe('BLOCKED');
  });

  it('allows a same-group match in a generated group stage', () => {
    const setup: LinkSetup = { stages: [{ ...groupStage, config: { manual: false } }], groups: [{ id: 'g1', stage_id: 'group', name: 'Group A', team_ids: ['a', 'b'] }], matches: [fixture({ status: 'COMPLETED' })] };
    expect(planTournamentMatch(setup, 'a', 'b')).toMatchObject({ kind: 'ADD_GROUP_FIXTURE', round: 2 });
  });

  it('does not add group matches once knockout fixtures exist', () => {
    const setup: LinkSetup = {
      stages: [groupStage, { id: 'ko', type: 'KNOCKOUT' }],
      groups: [{ id: 'g1', stage_id: 'group', name: 'Group A', team_ids: ['a', 'b'] }],
      matches: [fixture({ id: 'k', stageId: 'ko', teamA: 'c', teamB: 'd' })],
    };
    expect(planTournamentMatch(setup, 'a', 'b').kind).toBe('BLOCKED');
  });
});

describe('nextFreeRound', () => {
  it('ignores fixtures in other stages and for other teams', () => {
    expect(nextFreeRound([fixture({ stageId: 'ko' }), fixture({ teamA: 'c', teamB: 'd' })], 'group', 'a', 'b')).toBe(1);
  });
});
