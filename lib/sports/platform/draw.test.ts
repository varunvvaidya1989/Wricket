import { describe, expect, it } from 'vitest';

import { drawIssues, drawMatchCount, drawMatchLabel, groupLayout, groupQualifiers, knockoutLayout, knockoutMatchName, knockoutRoundName, moveToGroup, qualifierLayout, seedLines, shuffled, swapProblem, swapSlots } from './draw';

const names = (count: number) => Array.from({ length: count }, (_, index) => `e${index + 1}`);
const pairs = (lines: (string | null)[]) => Array.from({ length: lines.length / 2 }, (_, index) => [lines[index * 2], lines[index * 2 + 1]]);

describe('suggested draws', () => {
  it('keeps the top seeds apart until the end', () => {
    expect(seedLines(8)).toEqual([1, 8, 5, 4, 3, 6, 7, 2]);
    for (const size of [2, 4, 8, 16, 32, 64, 128, 256]) {
      let lines = seedLines(size);
      expect([...lines].sort((a, b) => a - b)).toEqual(Array.from({ length: size }, (_, index) => index + 1));
      // If every favourite wins, each round pairs the best left with the worst left.
      while (lines.length > 1) {
        const total = lines.length + 1;
        lines = Array.from({ length: lines.length / 2 }, (_, index) => {
          expect(lines[index * 2] + lines[index * 2 + 1]).toBe(total);
          return Math.min(lines[index * 2], lines[index * 2 + 1]);
        });
      }
    }
  });

  it('gives byes to the strongest and never leaves a match empty', () => {
    for (let count = 2; count <= 65; count += 1) {
      const [lines] = knockoutLayout(names(count));
      expect(lines.filter(Boolean)).toHaveLength(count);
      const byes = pairs(lines).filter(pair => pair.includes(null)).map(pair => pair.find(Boolean));
      expect(pairs(lines).every(pair => pair.some(Boolean))).toBe(true);
      expect(byes.sort()).toEqual(names(lines.length - count).sort());
    }
  });

  it('balances groups', () => {
    expect(groupLayout(names(7), 2)).toEqual([['e1', 'e4', 'e5'], ['e2', 'e3', 'e6', 'e7']]);
    expect(groupLayout(names(4), 1)).toEqual([names(4)]);
  });

  it('keeps group rivals apart in the first knockout round', () => {
    for (let groups = 2; groups <= 16; groups += 1) {
      for (const perGroup of [1, 2, 3, 4]) {
        const qualifiers = Array.from({ length: perGroup }, (_, place) => Array.from({ length: groups }, (_, group) => ({ entryId: `${group}-${place}`, group }))).flat();
        const [lines] = qualifierLayout(qualifiers);
        expect(lines.filter(Boolean).sort()).toEqual(qualifiers.map(item => item.entryId).sort());
        for (const [a, b] of pairs(lines)) expect(Boolean(a && b && a.split('-')[0] === b.split('-')[0]), `${groups}x${perGroup}: ${a} v ${b}`).toBe(false);
      }
    }
  });

  it('ranks qualifiers and reports a tie across the cut', () => {
    const row = (entryId: string, group: number, rank: number, points: number) => ({ entryId, group, rank, points, won: 0, played: 2 });
    const result = groupQualifiers([row('a1', 1, 1, 4), row('a2', 1, 2, 2), row('a3', 1, 2, 2), row('b1', 2, 1, 6), row('b2', 2, 2, 3), row('b3', 2, 3, 0)], 2);
    expect(result.qualifiers.map(item => item.entryId)).toEqual(['b1', 'a1', 'b2', 'a2']);
    expect(result.levelGroups).toEqual([1]);
  });
});

describe('editing a draw', () => {
  it('swaps and moves without changing the original', () => {
    const layout = groupLayout(names(6), 2);
    expect(swapSlots(layout, { line: 0, index: 0 }, { line: 1, index: 0 })).toEqual([['e2', 'e4', 'e5'], ['e1', 'e3', 'e6']]);
    expect(moveToGroup(layout, { line: 0, index: 1 }, 1)).toEqual([['e1', 'e5'], ['e2', 'e3', 'e6', 'e4']]);
    expect(layout).toEqual([['e1', 'e4', 'e5'], ['e2', 'e3', 'e6']]);
  });
  it('refuses a swap that empties a match', () => {
    const layout = [['a', null, null, 'b', 'c', 'd', 'e', 'f']];
    expect(swapProblem(layout, 'KNOCKOUT', { line: 0, index: 0 }, { line: 0, index: 2 })).toMatch(/nobody/);
    expect(swapProblem(layout, 'KNOCKOUT', { line: 0, index: 0 }, { line: 0, index: 4 })).toBeUndefined();
  });
  it('explains what is wrong before confirming', () => {
    const base = { layout: [['a', 'b', 'c']], format: 'ROUND_ROBIN' as const, legs: 1, approvedIds: ['a', 'b', 'c'], isTournament: false, tieMatchCount: 0 };
    expect(drawIssues(base)).toEqual({ blocking: [], warnings: [] });
    expect(drawIssues({ ...base, approvedIds: ['a', 'b', 'd'] })).toEqual({ blocking: ['1 entrant is no longer approved. Make a new suggestion.'], warnings: ['1 approved entrant is not in this draw.'] });
    expect(drawIssues({ ...base, layout: [['a', 'b'], ['c']] }).blocking).toEqual(['Every group needs at least two entrants.']);
    expect(drawIssues({ ...base, layout: [names(40)], approvedIds: names(40) }).blocking[0]).toMatch(/780 matches/);
    expect(drawIssues({ ...base, layout: [['a', 'b']], format: 'KNOCKOUT', isTournament: true, tieMatchCount: 4, fromGroups: true })).toEqual({ blocking: ['A knockout tie needs an odd number of matches so that one side wins.'], warnings: [] });
  });
  it('counts matches and names rounds', () => {
    expect(drawMatchCount([['a', null, 'b', 'c']], 'KNOCKOUT', 1)).toBe(2);
    expect(drawMatchCount([['a', 'b', 'c'], ['d', 'e']], 'ROUND_ROBIN', 2)).toBe(8);
    expect([1, 2, 3, 4, 5].map(round => knockoutRoundName(round, 5))).toEqual(['Round of 32', 'Round of 16', 'Quarter-finals', 'Semi-finals', 'Final']);
    expect([knockoutMatchName(1, 4, 4), knockoutMatchName(2, 1, 4), knockoutMatchName(4, 0, 4)]).toEqual(['Round of 16, match 5', 'Quarter-final 2', 'Final']);
    const spot = { fixtureId: 'f', groupNumber: 2, round: 1, position: 1 };
    expect(drawMatchLabel([{ format: 'KNOCKOUT', layout: [names(4)], matches: [spot] }], 'f')).toBe('Semi-final 2');
    expect(drawMatchLabel([{ format: 'ROUND_ROBIN', layout: [names(3), names(3)], matches: [spot] }], 'f')).toBe('Group B · Round 1');
    expect(drawMatchLabel([], 'f')).toBeUndefined();
    expect(shuffled(names(9)).sort()).toEqual(names(9));
  });
});
