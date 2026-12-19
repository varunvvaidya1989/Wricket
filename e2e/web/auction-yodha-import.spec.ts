import { expect, test, type Page } from '@playwright/test';
import { fakeSupabase, TOURNAMENT } from './fakeSupabase';

// Real screen; the server function is faked. Its rules run for real in auction-yodha-import-migration.test.ts.
const LIONS = '00000000-0000-4000-8000-0000000000c1';
interface Server { flag: boolean; access: string | null; listError?: { code: string; error: string }; importError?: { code: string; error: string }; calls: any[] }

async function openImport(page: Page, options: Partial<Server> = {}) {
  const server: Server = { flag: true, access: 'OWNER', calls: [], ...options };
  await fakeSupabase(page, () => true, ({ path, body, reply }) => {
    if (path === 'rpc/get_cricket_tournament_access') return reply(server.access);
    if (path === 'sport_feature_flags') return reply([{ feature_key: 'auction_yodha_import', sport_id: null, enabled: server.flag, rollout_percentage: 100, config: {} }]);
    if (path !== '/functions/v1/auction-yodha-import') return undefined;
    const sent = body();
    server.calls.push(sent);
    if (sent.action === 'list') {
      if (server.listError) return reply(server.listError, 404);
      const auction = { auctionName: 'Main auction', teamCount: 2, date: '2026-12-10', venue: 'Pune' };
      return reply({ linked: false, auctions: [
        { ...auction, auctionId: 'a1', tournamentId: 't1', tournamentName: 'Winter Auction', importedElsewhere: false },
        { ...auction, auctionId: 'a2', tournamentId: 't2', tournamentName: 'Old Auction', importedElsewhere: true },
      ] });
    }
    if (sent.action === 'import') return server.importError ? reply(server.importError, 409)
      : reply({ teamsCreated: 1, imported: 2, assigned: 0, moved: 0, unchanged: 0, skipped: [{ id: 'p3', name: 'Dev', reason: 'BACKED_OUT' }] });
    const player = (id: string, teamId: string, name: string, extra = {}) => {
      const edit = sent.players[id] ?? {};
      return { id, teamId, name, role: 'BAT', phone: '+919876500001', email: '', status: edit.excluded ? 'EXCLUDED' : 'NEW', isCaptain: false, isIcon: false, currentTeam: null, ...extra };
    };
    const fixed = sent.players.p2?.phone;
    return reply({
      tournamentName: 'Winter Auction', squadVersion: 3, blockers: [],
      teams: [{ id: 'ta', name: 'Lions', linkedTeamId: null, targetTeamId: sent.teams.ta ?? null }, { id: 'tb', name: 'Tigers', linkedTeamId: null, targetTeamId: sent.teams.tb ?? null }],
      availableTeams: [{ id: LIONS, name: 'lions' }], removed: [{ name: 'Gone Player', team: 'Lions' }],
      players: [player('p1', 'ta', 'Amit Shah', { isCaptain: true }),
        player('p2', 'ta', 'Ravi Kumar', fixed ? { phone: fixed, role: sent.players.p2.role } : { phone: '', role: '', status: 'INVALID_ROLE' }),
        player('p3', 'tb', 'Dev', { status: 'BACKED_OUT' }), player('p4', 'tb', 'Sam', {})],
    });
  });
  await page.goto(`/wricket/tournament/${TOURNAMENT}/auction-import`);
  return server;
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('matches a team, completes details, leaves a player out and imports', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const server = await openImport(page);
  await expect(page.getByText('Winter Auction', { exact: true })).toBeVisible({ timeout: 45_000 });
  await expect(page.getByText('Already imported into another SportStage tournament')).toBeVisible();
  await expect(button(page, 'Review squads, Old Auction, Main auction')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('1-list.png'), fullPage: true });
  await button(page, 'Review squads, Winter Auction, Main auction').click();

  await expect(page.getByText('Amit Shah (Captain)', { exact: true })).toBeVisible();
  await expect(page.getByText('1 player need details')).toHaveCount(0);
  await expect(page.getByText('1 player needs details', { exact: true })).toBeVisible();
  await expect(page.getByText('Gone Player', { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('2-preview.png'), fullPage: true });

  await page.getByRole('radiogroup', { name: 'SportStage team for Lions' }).getByRole('radio', { name: 'lions', exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'SportStage team for Lions' }).getByRole('radio', { name: 'lions', exact: true })).toBeChecked();
  await expect(page.getByRole('radiogroup', { name: 'SportStage team for Tigers' })).toHaveCount(0);

  await button(page, 'Add details for Ravi Kumar').click();
  await page.getByRole('radio', { name: 'Bowler', exact: true }).click();
  await page.getByLabel('Phone number').fill('9876500002');
  await page.screenshot({ path: info.outputPath('3-details.png'), fullPage: true });
  await button(page, 'Save details').click();
  await expect(button(page, 'Import 3 players')).toBeEnabled();
  await page.getByRole('checkbox', { name: 'Import Sam' }).click();
  await expect(button(page, 'Import 2 players')).toBeEnabled();
  await button(page, 'Import 2 players').click();

  await expect(page.getByText('Squads are in SportStage.', { exact: true })).toBeVisible();
  await expect(page.getByText('1 player not imported', { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('4-done.png'), fullPage: true });
  expect(server.calls.at(-1)).toEqual({
    action: 'import', tournamentId: TOURNAMENT, auctionId: 'a1', squadVersion: 3, teams: { ta: LIONS },
    players: { p2: { name: 'Ravi Kumar', role: 'BOWL', phone: '9876500002', email: '' }, p4: { excluded: true } },
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('explains an unmatched account, retries, and shows a refused import', async ({ page }) => {
  const server = await openImport(page, { listError: { code: 'ACCOUNT_NOT_FOUND', error: 'No AuctionYodha account uses your verified phone number.' } });
  await expect(page.getByText('No AuctionYodha account uses your verified phone number.')).toBeVisible({ timeout: 45_000 });
  server.listError = undefined;
  await button(page, 'Try again').click();
  await button(page, 'Review squads, Winter Auction, Main auction').click();
  server.importError = { code: 'SQUADS_CHANGED', error: 'The squads changed in AuctionYodha.' };
  await button(page, 'Import 2 players').click();
  await expect(page.getByText('The squads changed in AuctionYodha.')).toBeVisible();
  await expect(button(page, 'Check again')).toBeEnabled();
});

test('sends an organiser without a verified phone to verify it', async ({ page }) => {
  await openImport(page, { listError: { code: 'CONTACT_REQUIRED', error: 'Verify your phone first.' } });
  await expect(page.getByText('Verify your phone first.')).toBeVisible({ timeout: 45_000 });
  await button(page, 'Verify phone number').click();
  await expect(page).toHaveURL(/\/login-methods$/);
  await expect(page.getByLabel('Sign-in phone')).toBeVisible();
});

test('asks AuctionYodha nothing when switched off or without organiser access', async ({ page }) => {
  const server = await openImport(page, { flag: false });
  await expect(page.getByText('AuctionYodha import is unavailable')).toBeVisible({ timeout: 45_000 });
  server.flag = true; server.access = null;
  await page.reload();
  await expect(page.getByText('Organiser access required')).toBeVisible({ timeout: 45_000 });
  expect(server.calls).toEqual([]);
});
