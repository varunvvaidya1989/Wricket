import { describe, expect, it } from 'vitest';
import type { CloudMatchEvent } from '@/lib/supabase/liveMatchApi';
import { ballToken, ballsFromCommentary, creaseState, currentOver, inningsProgress, momentum, overSummaries, type BroadcastBall } from './broadcast';

let seq = 0;
function ball(partial: Partial<BroadcastBall>): BroadcastBall {
  seq += 1;
  return { id: `b${seq}`, overNo: 0, legalBallInOver: 1, runsBat: 0, runsExtra: 0, extraKind: null, isLegal: true, isWicket: false,
    strikerId: 'a', nonStrikerId: 'b', bowlerId: 'x', ...partial };
}
const names = (id: string) => id.toUpperCase();

describe('ballToken', () => {
  it.each([
    [{}, '•', 'dot'], [{ runsBat: 2 }, '2', 'run'], [{ runsBat: 4 }, '4', 'four'], [{ runsBat: 6 }, '6', 'six'],
    [{ isWicket: true }, 'W', 'wicket'], [{ extraKind: 'WIDE', runsExtra: 1, isLegal: false }, 'wd', 'extra'],
    [{ extraKind: 'WIDE', runsExtra: 3, isLegal: false }, '3wd', 'extra'], [{ extraKind: 'LEG_BYE', runsExtra: 2 }, '2lb', 'extra'],
    [{ extraKind: 'NO_BALL', runsExtra: 1, runsBat: 6, isLegal: false }, '6nb', 'six'],
  ] as const)('%o → %s', (partial, label, tone) => {
    expect(ballToken(ball(partial as Partial<BroadcastBall>))).toEqual({ label, tone });
  });
});

describe('ballsFromCommentary', () => {
  it('keeps one innings in chronological order', () => {
    const event = (sequence: number, inningsId: string, runs: number): CloudMatchEvent => ({ id: `e${sequence}`, sequence, kind: 'BALL_RECORDED', createdAt: '', payload: { innings_id: inningsId, runs_bat: runs, is_legal: true, striker_id: 'a', non_striker_id: 'b', bowler_id: 'x' } });
    const result = ballsFromCommentary([event(3, 'i1', 6), event(2, 'i2', 1), event(1, 'i1', 4)], 'i1');
    expect(result.map(item => item.runsBat)).toEqual([4, 6]);
  });
});

describe('overs', () => {
  const balls = [ball({ runsBat: 4 }), ball({ legalBallInOver: 2, isWicket: true }), ball({ overNo: 1, runsBat: 6 }), ball({ overNo: 1, extraKind: 'WIDE', runsExtra: 1, isLegal: false })];
  it('summarises runs, wickets and boundaries per over', () => {
    expect(overSummaries(balls)).toEqual([{ over: 1, runs: 4, wickets: 1, boundaries: 1 }, { over: 2, runs: 7, wickets: 0, boundaries: 1 }]);
  });
  it('shows the latest over with the legal balls left', () => {
    expect(currentOver(balls)).toMatchObject({ overNo: 1, remainingLegal: 5 });
    expect(currentOver(balls).balls).toHaveLength(2);
  });
});

describe('creaseState', () => {
  it('rotates strike on odd runs and tracks the bowler', () => {
    const state = creaseState([ball({ runsBat: 1 })], names);
    expect(state.striker).toMatchObject({ id: 'b', onStrike: true });
    expect(state.nonStriker).toMatchObject({ id: 'a', runs: 1, balls: 1 });
    expect(state.bowler).toMatchObject({ name: 'X', runs: 1, balls: 1, wickets: 0 });
  });
  it('honours an explicit no-rotation (declared runs)', () => {
    expect(creaseState([ball({ runsBat: 3, rotateStrike: false })], names).striker?.id).toBe('a');
  });
  it('swaps at the end of an over', () => {
    expect(creaseState([ball({ legalBallInOver: 6 })], names).striker?.id).toBe('b');
  });
  it('removes the dismissed batter and resets the partnership', () => {
    const state = creaseState([ball({ runsBat: 2 }), ball({ isWicket: true, outPlayerId: 'a', dismissalKind: 'BOWLED' })], names);
    expect(state.striker).toBeUndefined();
    expect(state.nonStriker?.id).toBe('b');
    expect(state.bowler?.wickets).toBe(1);
    expect(state.partnership).toEqual({ runs: 0, balls: 0 });
  });
  it('does not credit run outs to the bowler', () => {
    expect(creaseState([ball({ isWicket: true, outPlayerId: 'b', dismissalKind: 'RUN_OUT' })], names).bowler?.wickets).toBe(0);
  });
});

describe('momentum and progress', () => {
  it('reads a run surge as batting momentum', () => {
    const quiet = Array.from({ length: 12 }, () => ball({ runsBat: 1 }));
    const surge = Array.from({ length: 12 }, () => ball({ runsBat: 6 }));
    expect(momentum([...quiet, ...surge]).score).toBeGreaterThan(0.35);
    expect(momentum([...quiet, ...Array.from({ length: 12 }, () => ball({}))]).score).toBeLessThan(-0.35);
    expect(momentum([]).label).toBe('Even');
  });
  it('uses target share in a chase and overs share otherwise', () => {
    expect(inningsProgress(75, 30, 20, 150)).toEqual({ fraction: 0.5, value: '50%', caption: 'OF TARGET' });
    expect(inningsProgress(75, 60, 20)).toEqual({ fraction: 0.5, value: '50%', caption: 'OVERS DONE' });
  });
});
