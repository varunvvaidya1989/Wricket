import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { IDS, MEMBER, ORGANISER, STRANGER, Scorer, createMatch, playerId, seedTournamentMatches } from '@/lib/streaming/scale/feedFixture';
import { createStage1Db, runAs, type Persona } from '@/lib/streaming/scale/stage1Db';

// 20261215120000_scoring_handover.sql on top of every migration (PGlite).
const MATCH = '00000000-0000-4000-8000-0000000000f1';
const INNINGS = '00000000-0000-4000-8000-0000000000f2';

interface DbError { message: string; hint?: string; detail?: string }

async function acquire(db: PGlite, who: Persona, device: string) {
  const [row] = await runAs<{ lease: { lease_token: string; expires_at: string } }>(db, who,
    'select public.acquire_scoring_lease($1, $2) as lease', [MATCH, device]);
  return row.lease;
}

async function takeOver(db: PGlite, who: Persona, device: string) {
  const [row] = await runAs<{ lease: { lease_token: string; previous_holder_name: string | null; was_active: boolean } }>(db, who,
    'select public.take_over_scoring_lease($1, $2) as lease', [MATCH, device]);
  return row.lease;
}

async function release(db: PGlite, who: Persona, token: string) {
  const [row] = await runAs<{ released: boolean }>(db, who, 'select public.release_scoring_lease($1, $2) as released', [MATCH, token]);
  return row.released;
}

async function refusal(promise: Promise<unknown>): Promise<DbError> {
  try {
    await promise;
  } catch (error) {
    return error as DbError;
  }
  throw new Error('expected a refusal');
}

async function expireLease(db: PGlite) {
  await db.exec(`update public.scoring_leases set expires_at = now() - interval '1 second' where match_id = '${MATCH}'`);
}

async function appendBall(db: PGlite, who: Persona, token: string, id: string) {
  const [match] = await runAs<{ current_sequence: number }>(db, who, 'select current_sequence from public.matches where id = $1', [MATCH]);
  return runAs(db, who, 'select public.append_match_event($1, $2, $3, $4, $5, $6) as result', [
    MATCH, id, Number(match.current_sequence), token, 'BALL_RECORDED',
    JSON.stringify({ innings_id: INNINGS, over_no: 0, ball_in_over: 1, legal_ball_in_over: 1, striker_id: playerId('A', 1),
      non_striker_id: playerId('A', 2), bowler_id: playerId('B', 11), runs_bat: 1, runs_extra: 0, extra_kind: null,
      is_legal: true, is_wicket: false }),
  ]);
}

describe('scoring hand-over migration', () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await createStage1Db();
    await seedTournamentMatches(db);
  }, 120_000);

  afterAll(async () => { await db?.close(); });

  beforeEach(async () => {
    await db.exec(`delete from public.matches where id = '${MATCH}'`);
    await createMatch(db, MATCH, 'PUBLIC', INNINGS);
  });

  it('renews for the same device without changing the token', async () => {
    const first = await acquire(db, MEMBER, 'phone-a');
    const second = await acquire(db, MEMBER, 'phone-a');
    expect(second.lease_token).toBe(first.lease_token);
    expect(Date.parse(second.expires_at)).toBeGreaterThanOrEqual(Date.parse(first.expires_at));
  });

  it('refuses another device while held, saying who holds it and until when', async () => {
    await acquire(db, MEMBER, 'phone-a');
    const error = await refusal(acquire(db, ORGANISER, 'phone-b'));
    expect(error.message).toBe('Another scorer currently holds this match');
    expect(error.hint).toBe('SCORING_HELD');
    const detail = JSON.parse(error.detail ?? '{}');
    expect(detail).toMatchObject({ holderName: 'Member', sameAccount: false });
    expect(Date.parse(detail.expiresAt)).toBeGreaterThan(Date.now() - 1000);
    expect(detail.lastActiveAt).toBeTruthy();

    // Same scorer on a new phone is told it is their own account.
    const own = await refusal(acquire(db, MEMBER, 'phone-c'));
    expect(JSON.parse(own.detail ?? '{}').sameAccount).toBe(true);
  });

  it('lets an organiser take over at once; the old device can no longer score or quietly reclaim', async () => {
    const old = await acquire(db, MEMBER, 'phone-a');
    await appendBall(db, MEMBER, old.lease_token, 'ball-1');

    const taken = await takeOver(db, ORGANISER, 'phone-b');
    expect(taken).toMatchObject({ previous_holder_name: 'Member', was_active: true });
    expect(taken.lease_token).not.toBe(old.lease_token);

    // The old device's upload with its old token is refused.
    expect((await refusal(appendBall(db, MEMBER, old.lease_token, 'ball-stale'))).message).toMatch(/lease is missing or expired/i);

    // Even after the new holder goes quiet, the old device must take over explicitly.
    await expireLease(db);
    const moved = await refusal(acquire(db, MEMBER, 'phone-a'));
    expect(moved.hint).toBe('SCORING_MOVED');
    expect(moved.message).toBe('Scoring moved to another device');
    expect(JSON.parse(moved.detail ?? '{}')).toMatchObject({ holderName: 'Organiser' });

    // The new holder scores normally.
    await appendBall(db, ORGANISER, (await acquire(db, ORGANISER, 'phone-b')).lease_token, 'ball-2');

    const audit = await db.query<{ actor_id: string; details: { previous_account_id: string; was_active: boolean } }>(
      `select actor_id, details from public.audit_logs where entity_id = $1 and action = 'SCORING_TAKEN_OVER'`, [MATCH]);
    expect(audit.rows[0]).toMatchObject({ actor_id: IDS.organiser, details: { previous_account_id: IDS.member, was_active: true } });
  });

  it('lets a superseded device take scoring back explicitly', async () => {
    await acquire(db, MEMBER, 'phone-a');
    await takeOver(db, ORGANISER, 'phone-b');
    const back = await takeOver(db, MEMBER, 'phone-a');
    expect(back).toMatchObject({ previous_holder_name: 'Organiser', was_active: true });
    // phone-a is the holder again and renews normally; phone-b is now superseded.
    expect((await acquire(db, MEMBER, 'phone-a')).lease_token).toBe(back.lease_token);
    await expireLease(db);
    expect((await refusal(acquire(db, ORGANISER, 'phone-b'))).hint).toBe('SCORING_MOVED');
  });

  it('frees the match on release; the next device starts at once and the released one is superseded', async () => {
    const held = await acquire(db, MEMBER, 'phone-a');
    expect(await release(db, MEMBER, held.lease_token)).toBe(true);
    await acquire(db, ORGANISER, 'phone-b');
    expect((await refusal(acquire(db, MEMBER, 'phone-a'))).hint).toBe('SCORING_MOVED');
  });

  it('treats a natural expiry claimed by another device like a hand-over', async () => {
    await acquire(db, MEMBER, 'phone-a');
    await expireLease(db);
    await acquire(db, ORGANISER, 'phone-b');
    expect((await refusal(acquire(db, MEMBER, 'phone-a'))).hint).toBe('SCORING_MOVED');
  });

  it('keeps the lease for the same device after it expires with nobody else claiming it', async () => {
    const held = await acquire(db, MEMBER, 'phone-a');
    await expireLease(db);
    expect((await acquire(db, MEMBER, 'phone-a')).lease_token).toBe(held.lease_token);
  });

  it('refuses people who cannot score, and releases only with the holder\'s own token', async () => {
    const held = await acquire(db, MEMBER, 'phone-a');
    expect((await refusal(takeOver(db, STRANGER, 'phone-x'))).message).toMatch(/not authorised to score/i);
    expect(await release(db, ORGANISER, held.lease_token)).toBe(false);
    expect(await release(db, MEMBER, 'not-the-token')).toBe(false);
    expect((await refusal(acquire(db, ORGANISER, 'phone-b'))).hint).toBe('SCORING_HELD');
  });

  it('refuses hand-over for matches that are not open for scoring', async () => {
    await db.exec(`update public.matches set status = 'COMPLETED' where id = '${MATCH}'`);
    expect((await refusal(takeOver(db, ORGANISER, 'phone-b'))).message).toMatch(/not authorised to score/i);
  });

  it('blocks direct client writes to the lease table', async () => {
    const held = await acquire(db, MEMBER, 'phone-a');
    expect((await refusal(runAs(db, ORGANISER, `update public.scoring_leases set account_id = $1, device_id = 'phone-b' where match_id = $2`,
      [IDS.organiser, MATCH]))).message).toMatch(/permission denied/i);
    expect((await refusal(runAs(db, MEMBER, 'delete from public.scoring_leases where match_id = $1', [MATCH]))).message).toMatch(/permission denied/i);
    // Staff can still read who holds it.
    const rows = await runAs<{ lease_token: string }>(db, ORGANISER, 'select lease_token from public.scoring_leases where match_id = $1', [MATCH]);
    expect(rows[0]?.lease_token).toBe(held.lease_token);
  });

  it('keeps the app\'s scoring flow working end to end', async () => {
    const scorer = new Scorer(db, MATCH, INNINGS, MEMBER);
    await scorer.start();
    await scorer.ball({ runsBat: 4, striker: playerId('A', 1), nonStriker: playerId('A', 2), bowler: playerId('B', 11) });
    const [snapshot] = await runAs<{ runs: number }>(db, ORGANISER,
      `select (scoreboard ->> 'total_runs')::int as runs from public.match_snapshots where match_id = $1`, [MATCH]);
    expect(snapshot.runs).toBe(4);
  });
});
