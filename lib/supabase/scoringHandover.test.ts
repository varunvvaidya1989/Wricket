import { describe, expect, it } from 'vitest';

import {
  ScoringLeaseBlockedError, formatCountdown, handoverCopy, leaveWithUnsentMessage, scoringLeaseBlockFrom, secondsUntilFree,
  type ScoringLeaseBlock,
} from './scoringHandover';

const NOW = Date.parse('2026-12-15T10:00:00Z');

describe('scoringLeaseBlockFrom', () => {
  it('reads a held refusal with its detail', () => {
    expect(scoringLeaseBlockFrom({
      message: 'Another scorer currently holds this match', hint: 'SCORING_HELD',
      details: JSON.stringify({ holderName: 'Asha', sameAccount: true, expiresAt: '2026-12-15T10:01:20Z', lastActiveAt: '2026-12-15T09:59:20Z' }),
    })).toEqual({ kind: 'HELD', holderName: 'Asha', sameAccount: true, expiresAt: '2026-12-15T10:01:20Z', lastActiveAt: '2026-12-15T09:59:20Z' });
  });

  it('reads a moved refusal', () => {
    expect(scoringLeaseBlockFrom({ message: 'Scoring moved to another device', hint: 'SCORING_MOVED', details: '{"holderName":"Ravi"}' }))
      .toEqual({ kind: 'MOVED', holderName: 'Ravi', takenOverAt: undefined });
  });

  it('recognises an older server by its message, without detail', () => {
    expect(scoringLeaseBlockFrom({ message: 'Another scorer currently holds this match' }))
      .toEqual({ kind: 'HELD', holderName: undefined, sameAccount: false, expiresAt: undefined, lastActiveAt: undefined });
  });

  it('tolerates unreadable detail and ignores other errors', () => {
    expect(scoringLeaseBlockFrom({ message: 'x', hint: 'SCORING_MOVED', details: 'not json' })).toMatchObject({ kind: 'MOVED' });
    expect(scoringLeaseBlockFrom({ message: 'You are not authorised to score this match' })).toBeNull();
    expect(scoringLeaseBlockFrom(new Error('Offline'))).toBeNull();
    expect(scoringLeaseBlockFrom(null)).toBeNull();
  });

  it('passes a typed error through', () => {
    const block: ScoringLeaseBlock = { kind: 'MOVED' };
    expect(scoringLeaseBlockFrom(new ScoringLeaseBlockedError(block, 'moved'))).toBe(block);
  });
});

describe('countdown', () => {
  const held = (expiresAt?: string): ScoringLeaseBlock => ({ kind: 'HELD', sameAccount: false, expiresAt });

  it('counts whole seconds until the lease frees up', () => {
    expect(secondsUntilFree(held('2026-12-15T10:01:20Z'), NOW)).toBe(80);
    expect(secondsUntilFree(held('2026-12-15T10:00:00.400Z'), NOW)).toBe(1);
    expect(secondsUntilFree(held('2026-12-15T09:59:00Z'), NOW)).toBe(0);
    expect(secondsUntilFree(held(), NOW)).toBe(0);
    expect(secondsUntilFree({ kind: 'MOVED' }, NOW)).toBe(0);
  });

  it('formats minutes and seconds', () => {
    expect(formatCountdown(80)).toBe('1:20');
    expect(formatCountdown(5)).toBe('0:05');
    expect(formatCountdown(-3)).toBe('0:00');
  });
});

describe('handoverCopy', () => {
  it('names the holder, when they were last active, and the countdown', () => {
    const copy = handoverCopy({ kind: 'HELD', holderName: 'Asha', sameAccount: false,
      expiresAt: '2026-12-15T10:01:20Z', lastActiveAt: '2026-12-15T09:59:20Z' }, NOW, 0);
    expect(copy.title).toBe('Scoring is open on another device');
    expect(copy.body).toBe('This match is being scored by Asha, last active 40 s ago.');
    expect(copy.note).toBe('If that device stops scoring, you can start here in 1:20.');
    expect(copy.takeOverLabel).toBe('Take over scoring');
    expect(copy.confirmBody).toMatch(/stop scoring straight away/);
  });

  it('says when it is the same account on another device, and when the holder has gone quiet', () => {
    const copy = handoverCopy({ kind: 'HELD', sameAccount: true, expiresAt: '2026-12-15T09:59:00Z' }, NOW, 0);
    expect(copy.body).toBe('This match is being scored by your account on another device.');
    expect(copy.note).toMatch(/gone quiet/);
  });

  it('warns that unsent deliveries here are discarded when taking scoring back', () => {
    const copy = handoverCopy({ kind: 'MOVED', holderName: 'Ravi' }, NOW, 3);
    expect(copy.title).toBe('Scoring moved to another device');
    expect(copy.body).toMatch(/\(Ravi\)/);
    expect(copy.note).toBe('3 deliveries on this phone never reached the server and will be discarded.');
    expect(copy.takeOverLabel).toBe('Resume scoring here');
    expect(copy.confirmBody).toMatch(/reload the match from the server.*3 deliveries/);
    expect(handoverCopy({ kind: 'MOVED' }, NOW, 1).note).toMatch(/^1 delivery on this phone/);
    expect(handoverCopy({ kind: 'MOVED' }, NOW, 0).note).toBeUndefined();
  });
});

describe('leaveWithUnsentMessage', () => {
  it('keeps the usual text when everything is sent, and warns otherwise', () => {
    expect(leaveWithUnsentMessage(0)).toMatch(/saved and you can return/);
    expect(leaveWithUnsentMessage(1)).toMatch(/^1 delivery has not reached the server yet/);
    expect(leaveWithUnsentMessage(4)).toMatch(/^4 deliveries have not reached/);
  });
});
