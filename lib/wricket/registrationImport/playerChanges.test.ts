import { describe, expect, it } from 'vitest';
import { backoutState, checkPlayerForm, replacementCandidates } from './playerChanges';

describe('player form', () => {
  const values = { name: '  Ravi   Kumar ', role: 'WK' as const, phone: '98765 00002', email: ' Ravi@Example.com ' };
  it('normalises valid details for every role', () => {
    for (const role of ['BAT', 'BOWL', 'AR', 'WK'] as const) {
      expect(checkPlayerForm({ ...values, role })).toEqual({ player: { name: 'Ravi Kumar', role, phone: '+919876500002', email: 'ravi@example.com' } });
    }
  });
  it('explains what to fix', () => {
    expect(checkPlayerForm({ ...values, name: 'R' })).toHaveProperty('error', expect.stringContaining('name'));
    expect(checkPlayerForm({ ...values, phone: '12345' })).toHaveProperty('error', expect.stringContaining('10-digit'));
    expect(checkPlayerForm({ ...values, email: 'ravi@' })).toHaveProperty('error', expect.stringContaining('email'));
  });
});

describe('backouts', () => {
  const none = { replaces_registration_id: null };
  it('knows whether a place is vacant, replaced or never existed', () => {
    const changes = [{ id: 'out', ...none }, { id: 'in', replaces_registration_id: 'gone' }];
    const slots = [{ registration_id: 'out', team_id: 'team' }, { registration_id: 'in', team_id: 'team' }];
    expect(backoutState('out', changes, slots)).toEqual({ kind: 'VACANT', teamId: 'team' });
    expect(backoutState('gone', changes, slots)).toEqual({ kind: 'REPLACED', byId: 'in' });
    expect(backoutState('pool', changes, slots)).toEqual({ kind: 'NO_TEAM' });
  });
  it('offers only approved players without a team who have not replaced someone', () => {
    const rows = [['free', 'APPROVED'], ['busy', 'APPROVED'], ['used', 'APPROVED'], ['waiting', 'PENDING'], ['out', 'BACKED_OUT']].map(([id, status]) => ({ id, status }));
    expect(replacementCandidates(rows, [{ id: 'used', replaces_registration_id: 'old' }], [{ registration_id: 'busy', team_id: 'team' }]).map(row => row.id)).toEqual(['free']);
  });
});
