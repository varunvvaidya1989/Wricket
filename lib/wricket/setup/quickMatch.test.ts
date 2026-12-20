import { describe, expect, it } from 'vitest';
import { emptyQuickMatch, prepareQuickMatch, quickMatchPhone, quickTeamShortName, type QuickMatchDraft } from './quickMatch';

let next = 0;
const newId = () => `id-${next += 1}`;
const team = (name: string, players: [string, string][]) => ({ teamId: newId(), name, players: players.map(([n, phone]) => ({ key: newId(), name: n, phone })) });
const draft = (a: [string, string][], b: [string, string][]): QuickMatchDraft => ({ a: team('Street Kings', a), b: team('Park XI', b) });

describe('quick match setup', () => {
  it('normalises local, prefixed and formatted Indian mobile numbers to the same value', () => {
    for (const value of ['+91-9876543210', '9876543210', '+919876543210', '919876543210', '09876543210', '+91 (98765) 43210']) {
      expect(quickMatchPhone(value)).toBe('+919876543210');
    }
  });
  it('rejects incomplete local numbers even with a country code, extra digits and invalid characters', () => {
    for (const value of ['', '987654321', '+91-987654321', '91987654321', '+9198765432101', '5876543210', '+14155550123', '98765abc43210', '91+9876543210']) {
      expect(quickMatchPhone(value)).toBeNull();
    }
  });
  it('builds short names', () => {
    expect(quickTeamShortName('Street Kings')).toBe('SK');
    expect(quickTeamShortName('thunder')).toBe('THUN');
  });
  it('normalises players, ignores blank rows and keeps players without a number', () => {
    const result = prepareQuickMatch(draft([[' Asha  Rao ', '9876543210'], ['Dev', ''], ['', '']], [['Ravi', ''], ['Sam', '']]));
    expect(result.error).toBeUndefined();
    expect(result.teams.a).toMatchObject({ name: 'Street Kings', shortName: 'SK', players: [{ name: 'Asha Rao', phone: '+919876543210' }, { name: 'Dev', phone: null }] });
    expect(result.teams.b?.players).toEqual([{ name: 'Ravi', phone: null }, { name: 'Sam', phone: null }]);
  });
  it('rejects bad numbers, nameless players and one number used twice, also across teams', () => {
    expect(prepareQuickMatch(draft([['Asha', '+91-987654321']], [['Ravi', '']])).error).toBe('Enter a valid 10-digit Indian mobile number for Asha.');
    expect(prepareQuickMatch(draft([['', '9876543210']], [['Ravi', '']])).error).toContain('Enter a name');
    expect(prepareQuickMatch(draft([['Asha', '919876543210'], ['Dev', '']], [['Ravi', '+91-9876543210']])).error).toContain('same mobile number');
  });
  it('allows one typed team but not none', () => {
    const value = draft([['Asha', ''], ['Dev', '']], []);
    value.b = emptyQuickMatch(newId).b;
    const result = prepareQuickMatch(value);
    expect(result.error).toBeUndefined();
    expect(result.teams.b).toBeUndefined();
    expect(result.teams.a?.players).toHaveLength(2);
    expect(prepareQuickMatch(emptyQuickMatch(newId)).error).toContain('skip');
  });
  it('keeps all players when the two typed rosters have different sizes', () => {
    const many = Array.from({ length: 32 }, (_, i): [string, string] => [`P${i}`, '']);
    const result = prepareQuickMatch(draft(many, [['Ravi', ''], ['Sam', '']]));
    expect(result.error).toBeUndefined();
    expect(result.teams.a?.players).toHaveLength(32);
    expect(result.teams.b?.players).toHaveLength(2);
    expect(prepareQuickMatch(draft(many, [['Ravi', '']])).error).toBe('Add at least 2 players to Park XI.');
  });
});
