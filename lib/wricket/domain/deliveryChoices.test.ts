import { describe, expect, it } from 'vitest';
import { applyBall, type InningsState } from './scoring';
import { declaredRunsEvent, runOutDeliveryTotal, runOutEvent } from './deliveryChoices';

const start: InningsState = {
  totalRuns: 10, totalWickets: 1, legalBalls: 8, overNo: 1, legalBallInOver: 2,
  strikerId: 'striker', nonStrikerId: 'runner', bowlerId: 'bowler',
};

describe('declared runs', () => {
  it('credits the striker on a legal ball without changing ends by default', () => {
    const { ball, next } = applyBall(start, declaredRunsEvent(3));
    expect(ball).toMatchObject({ runsBat: 3, runsExtra: 0, extraKind: null, isLegal: true, isWicket: false });
    expect(next).toMatchObject({ totalRuns: 13, legalBalls: 9, strikerId: 'striker', nonStrikerId: 'runner' });
  });

  it('changes ends when the scorer says the batters crossed', () => {
    const { next } = applyBall(start, declaredRunsEvent(2, true));
    expect(next).toMatchObject({ strikerId: 'runner', nonStrikerId: 'striker' });
  });

  it('still swaps ends at the end of the over', () => {
    const { next } = applyBall({ ...start, legalBallInOver: 5 }, declaredRunsEvent(3));
    expect(next).toMatchObject({ overNo: 2, legalBallInOver: 0, strikerId: 'runner' });
  });

  it.each([0, -1, 1.5, 13])('rejects %s declared runs', runs => {
    expect(() => declaredRunsEvent(runs)).toThrow(RangeError);
  });
});

describe('run out after completed runs', () => {
  it('keeps completed runs and dismisses the chosen batter', () => {
    const { ball, next } = applyBall(start, runOutEvent({ completedRuns: 2, delivery: 'LEGAL', crossed: false, outPlayerId: 'runner', fielderId: 'f1', assistantFielderId: 'f2' }));
    expect(ball).toMatchObject({ runsBat: 2, isLegal: true, isWicket: true, dismissal: { kind: 'RUN_OUT', outPlayerId: 'runner', fielderId: 'f1', assistantFielderId: 'f2' } });
    expect(next).toMatchObject({ totalRuns: 12, totalWickets: 2, legalBalls: 9 });
  });

  it.each([
    // completed runs, crossed on the failed run, expected striker end afterwards
    [0, false, 'striker'],
    [0, true, 'runner'],
    [1, false, 'runner'],
    [1, true, 'striker'],
    [2, false, 'striker'],
    [3, true, 'striker'],
    [3, false, 'runner'],
  ] as const)('%i completed run(s), crossed=%s leaves %s at the striker end', (completedRuns, crossed, expectedStriker) => {
    const { next } = applyBall(start, runOutEvent({ completedRuns, delivery: 'LEGAL', crossed, outPlayerId: 'runner' }));
    expect(next.strikerId).toBe(expectedStriker);
  });

  it('records run outs on wides as extras, with the penalty', () => {
    const { ball, next } = applyBall(start, runOutEvent({ completedRuns: 1, delivery: 'WIDE', crossed: false, outPlayerId: 'striker' }));
    expect(ball).toMatchObject({ runsBat: 0, runsExtra: 2, extraKind: 'WIDE', isLegal: false, isWicket: true });
    expect(next.totalRuns).toBe(12);
    expect(runOutDeliveryTotal('WIDE', 1)).toBe(2);
  });

  it('credits bat runs on a no ball run out', () => {
    const { ball } = applyBall(start, runOutEvent({ completedRuns: 2, delivery: 'NO_BALL', crossed: false, outPlayerId: 'striker' }));
    expect(ball).toMatchObject({ runsBat: 2, runsExtra: 1, extraKind: 'NO_BALL', isLegal: false });
  });

  it('records byes completed before the run out', () => {
    const { ball } = applyBall(start, runOutEvent({ completedRuns: 1, delivery: 'BYE', crossed: false, outPlayerId: 'striker' }));
    expect(ball).toMatchObject({ runsBat: 0, runsExtra: 1, extraKind: 'BYE', isLegal: true });
  });

  it('rejects impossible run counts', () => {
    expect(() => runOutEvent({ completedRuns: 7, delivery: 'LEGAL', crossed: false, outPlayerId: 'striker' })).toThrow(RangeError);
  });
});
