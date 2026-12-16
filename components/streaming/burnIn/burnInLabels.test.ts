import { describe, expect, it } from 'vitest';

import type { RacquetScoreSnapshot } from '@/lib/streaming/contract';
import type { ScoreBugSnapshot } from '@/components/streaming/streamViewModel';

import { BURN_IN_NAME_POLICY, burnInLabels, burnInStrings, type BurnInLabels } from './burnInLabels';

const cricket: ScoreBugSnapshot = {
  key: 'k1',
  batting: 'Rovers',
  bowling: 'United',
  runs: 123,
  wickets: 4,
  overs: '12.3',
  balls: [{ id: 'b1', label: '4', tone: 'boundary' as ScoreBugSnapshot['balls'][number]['tone'] }],
  batters: [
    { id: 'p1', name: 'Virat Sharma', runs: 55, balls: 40 },
    { id: 'p2', name: 'Rohit Patel', runs: 12, balls: 9 },
  ],
  bowler: { name: 'James Anderson', wickets: 2, runs: 30, overs: '3.3' },
  target: 180,
};

const singles: RacquetScoreSnapshot = {
  kind: 'RACQUET',
  key: 'r1',
  sport: 'BADMINTON',
  detail: 'FULL',
  status: 'LIVE',
  sides: [
    { name: 'Lin Dan', unitsWon: 1, currentScore: '18', serving: true },
    { name: 'Lee Chong Wei', unitsWon: 0, currentScore: '20', serving: false },
  ],
  rounds: [[21, 19]],
  currentUnitLabel: 'GAME 2',
  context: 'GAME POINT',
};

const doubles: RacquetScoreSnapshot = {
  ...singles,
  key: 'r2',
  sides: [
    { name: 'Ann Lee / Bea Kim', unitsWon: 1, currentScore: '5', serving: false },
    { name: 'Cara Diaz / Dee Ng', unitsWon: 1, currentScore: '7', serving: true },
  ],
};

const text = (labels: BurnInLabels | undefined) => {
  expect(labels).toBeDefined();
  return burnInStrings(labels!).join(' • ').toLowerCase();
};

describe('burnInLabels: cricket', () => {
  it('shows team names, runs/wickets, overs and target', () => {
    const labels = burnInLabels({ kind: 'CRICKET', snapshot: cricket });
    expect(labels).toMatchObject({ kind: 'CRICKET', batting: 'Rovers', bowling: 'United', score: '123/4', overs: '12.3 ov', target: 'Target 180' });
  });

  it('never contains batter or bowler names', () => {
    const all = text(burnInLabels({ kind: 'CRICKET', snapshot: cricket }));
    for (const name of ['Virat', 'Sharma', 'Rohit', 'Patel', 'James', 'Anderson']) {
      expect(all).not.toContain(name.toLowerCase());
    }
    expect(JSON.stringify(burnInLabels({ kind: 'CRICKET', snapshot: cricket }))).not.toMatch(/Virat|Rohit|Anderson/);
  });

  it('keeps the key stable when only batters/bowler change, so no recapture', () => {
    const a = burnInLabels({ kind: 'CRICKET', snapshot: cricket })!;
    const b = burnInLabels({ kind: 'CRICKET', snapshot: { ...cricket, key: 'k2', batters: [], bowler: undefined } })!;
    expect(b.key).toBe(a.key);
    const c = burnInLabels({ kind: 'CRICKET', snapshot: { ...cricket, runs: 124 } })!;
    expect(c.key).not.toBe(a.key);
  });

  it('omits the target when there is none', () => {
    expect(burnInLabels({ kind: 'CRICKET', snapshot: { ...cricket, target: undefined } })).toMatchObject({ target: undefined });
  });
});

describe('burnInLabels: racquet', () => {
  it('uses "Side A" / "Side B" without team names, never the players (singles)', () => {
    const labels = burnInLabels({ kind: 'RACQUET', snapshot: singles });
    expect(labels).toMatchObject({
      kind: 'RACQUET',
      sides: [
        { label: 'Side A', units: '1', points: '18', serving: true },
        { label: 'Side B', units: '0', points: '20', serving: false },
      ],
      unitLabel: 'GAME 2',
      context: 'GAME POINT',
    });
    const all = text(labels);
    for (const name of ['lin dan', 'lee chong wei', 'lin', 'chong']) expect(all).not.toContain(name);
  });

  it('never shows doubles pairs or any partner name', () => {
    const all = text(burnInLabels({ kind: 'RACQUET', snapshot: doubles }));
    for (const name of ['ann lee', 'bea kim', 'cara diaz', 'dee ng', ' / ']) expect(all).not.toContain(name);
    expect(JSON.stringify(burnInLabels({ kind: 'RACQUET', snapshot: doubles }))).not.toMatch(/Ann|Bea|Cara|Dee/);
  });

  it('uses team or club names when given', () => {
    const labels = burnInLabels({ kind: 'RACQUET', snapshot: doubles, teamNames: ['Riverside BC', 'Hillview Club'] });
    expect(labels).toMatchObject({ sides: [{ label: 'Riverside BC' }, { label: 'Hillview Club' }] });
  });

  it('rejects "team names" that are really players or pairs', () => {
    const labels = burnInLabels({
      kind: 'RACQUET',
      snapshot: doubles,
      teamNames: ['Ann Lee / Bea Kim', 'Dee Ng'],
    });
    expect(labels).toMatchObject({ sides: [{ label: 'Side A' }, { label: 'Side B' }] });
    const pair = burnInLabels({ kind: 'RACQUET', snapshot: singles, teamNames: ['X / Y', undefined] });
    expect(pair).toMatchObject({ sides: [{ label: 'Side A' }, { label: 'Side B' }] });
  });

  it('drops a context or unit label that names a player', () => {
    const labels = burnInLabels({ kind: 'RACQUET', snapshot: { ...doubles, context: 'Ann Lee to serve', currentUnitLabel: 'GAME 3' } });
    expect(labels).toMatchObject({ context: undefined, unitLabel: 'GAME 3' });
  });

  it('shows the final games without the winner name', () => {
    const labels = burnInLabels({ kind: 'RACQUET', snapshot: { ...doubles, status: 'COMPLETED', winnerName: 'Ann Lee / Bea Kim' } });
    expect(labels).toMatchObject({ unitLabel: 'FINAL', context: undefined });
    expect(text(labels)).not.toContain('ann');
  });

  it('draws nothing before the match starts or when abandoned', () => {
    expect(burnInLabels({ kind: 'RACQUET', snapshot: { ...singles, status: 'SCHEDULED' } })).toBeUndefined();
    expect(burnInLabels({ kind: 'RACQUET', snapshot: { ...singles, status: 'ABANDONED' } })).toBeUndefined();
  });

  it('follows the team-names-only contract', () => {
    expect(BURN_IN_NAME_POLICY).toBe('TEAMS_ONLY');
  });
});
