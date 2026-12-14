import { describe, expect, it } from 'vitest';

import { manualGroupError } from './manual-fixture';
import type { FixtureMatch } from './types';

const groups = [
  { id: 'g1', stage_id: 's', name: 'Group A', team_ids: ['a', 'b', 'c'] },
  { id: 'g2', stage_id: 's', name: 'Group B', team_ids: ['d', 'e'] },
];
const match: FixtureMatch = { id: 'f', stageId: 's', groupId: 'g1', teamA: 'a', teamB: 'c', round: 1, leg: 1, status: 'SCHEDULED' };

describe('manualGroupError', () => {
  it('accepts a new group of unassigned teams', () => {
    expect(manualGroupError({ stageId: 's', name: 'Group C', teamIds: ['f', 'g'] }, groups, [])).toBeUndefined();
  });

  it('requires a name and two teams', () => {
    expect(manualGroupError({ stageId: 's', name: ' ', teamIds: ['f', 'g'] }, groups, [])).toMatch(/name/);
    expect(manualGroupError({ stageId: 's', name: 'C', teamIds: ['f', 'f'] }, groups, [])).toMatch(/two teams/);
  });

  it('rejects duplicate names and teams already in another group', () => {
    expect(manualGroupError({ stageId: 's', name: 'group b', teamIds: ['f', 'g'] }, groups, [])).toMatch(/name/);
    expect(manualGroupError({ stageId: 's', name: 'C', teamIds: ['d', 'g'] }, groups, [])).toMatch(/one group/);
  });

  it('lets a group keep its own name and teams while editing', () => {
    expect(manualGroupError({ id: 'g1', stageId: 's', name: 'Group A', teamIds: ['a', 'b', 'c', 'f'] }, groups, [match])).toBeUndefined();
  });

  it('blocks removing a team that has fixtures in the group', () => {
    expect(manualGroupError({ id: 'g1', stageId: 's', name: 'Group A', teamIds: ['a', 'b'] }, groups, [match])).toMatch(/cannot be removed/);
    expect(manualGroupError({ id: 'g1', stageId: 's', name: 'Group A', teamIds: ['a', 'c'] }, groups, [match])).toBeUndefined();
  });
});
