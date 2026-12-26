import { describe, expect, it } from 'vitest';

import { fixtureResult, fixtureStatusLabel, recordedResultLine, scoringMatchResult, undecidedFixtures } from './matchResult';

const names = ['Asha', 'Ben'] as const;
const playing = { isComplete: false };
const won = { isComplete: true, winner: 0 as const };
const fixture = (overrides: Partial<Parameters<typeof fixtureStatusLabel>[0]> = {}) => ({ status: 'SCHEDULED' as const, matches: [], ...overrides });

describe('scoring match result', () => {
  it('names the opponent of a side that retired, before the score is finished', () => {
    expect(scoringMatchResult({ status: 'COMPLETED', winnerSide: 1, outcome: 'RETIREMENT' }, playing, names))
      .toEqual({ winner: 1, title: 'Ben', detail: 'Asha retired' });
  });
  it('prefers the saved winner over the replayed score', () => {
    expect(scoringMatchResult({ status: 'COMPLETED', winnerSide: 1, outcome: 'SCORED' }, won, names)?.winner).toBe(1);
  });
  it('shows a won score that is not saved yet, but nothing for a match in play', () => {
    expect(scoringMatchResult({ status: 'LIVE' }, won, names)?.title).toBe('Asha');
    expect(scoringMatchResult({ status: 'LIVE' }, playing, names)).toBeUndefined();
  });
  it('never names a winner of an abandoned match', () => {
    expect(scoringMatchResult({ status: 'ABANDONED' }, won, names)?.winner).toBeUndefined();
  });
});

describe('fixture results', () => {
  it('describes how a match was decided', () => {
    const line = (outcome: 'SCORED' | 'RETIREMENT' | 'WALKOVER' | 'AWARDED') => recordedResultLine({ winnerEntryId: 'a', outcome }, () => 'Asha');
    expect(['SCORED', 'RETIREMENT', 'WALKOVER', 'AWARDED'].map(outcome => line(outcome as 'SCORED'))).toEqual([
      'Asha won', 'Asha won · opponent retired', 'Asha won by walkover', 'Asha won · awarded by organiser',
    ]);
    expect(recordedResultLine({ outcome: 'SCORED' }, () => undefined)).toBe('Drawn');
  });
  it('treats a tie as decided once clinched, with its last match still live', () => {
    const tie = fixture({ tie: { status: 'CLINCHED', winnerEntryId: 'a' }, matches: [{ scoringStatus: 'COMPLETED' }, {}] });
    expect(fixtureResult(tie)).toEqual({ winnerEntryId: 'a', outcome: 'SCORED' });
    expect(fixtureStatusLabel(tie)).toBe('Decided');
    expect(fixtureStatusLabel({ ...tie, matches: [{ scoringStatus: 'LIVE' }] })).toBe('Live');
  });
  it('lists fixtures that still need a result', () => {
    const open = [fixture(), fixture({ scoringStatus: 'ABANDONED' }), fixture({ tie: { status: 'IN_PROGRESS' } })];
    const closed = [fixture({ status: 'CANCELLED' }), fixture({ result: { winnerEntryId: 'a', outcome: 'WALKOVER' } }), fixture({ tie: { status: 'COMPLETED' } })];
    expect(undecidedFixtures([...open, ...closed])).toEqual(open);
  });
});
