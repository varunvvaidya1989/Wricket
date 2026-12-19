import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import * as XLSX from 'xlsx';
import { fakeSupabase, TOURNAMENT } from './fakeSupabase';

// Real screen, file picker, parser and download; Supabase responses are faked.
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

interface Server { flagEnabled: boolean; access: string | null; failImport: boolean; imports: Record<string, unknown>[] }

async function openImport(page: Page, options: Partial<Server> = {}) {
  const server: Server = { flagEnabled: true, access: 'OWNER', failImport: false, imports: [], ...options };
  await fakeSupabase(page, () => server.flagEnabled, ({ path, body, reply }) => {
    switch (path) {
      case 'rpc/get_cricket_tournament_access': return reply(server.access);
      case 'tournament_player_registrations': return reply([
        { contact_phone: '+919876500001', contact_phone_e164: '+919876500001', contact_email: null, identity_name: 'amit shah', status: 'APPROVED', players: { display_name: 'Amit Shah' } },
        { contact_phone: '+919876500009', contact_phone_e164: '+919876500009', contact_email: null, identity_name: 'dev', status: 'BACKED_OUT', players: { display_name: 'Dev' } },
      ]);
      case 'rpc/get_tournament_import_template': return reply({
        templateVersion: 1,
        tournament: { id: TOURNAMENT, name: 'Winter Cup', format: 'T20', startDate: '2027-01-10', endDate: null, venue: 'Pune', settings: { overs: null }, plannedTeamCount: 8, playersPerTeam: 11, organiserName: 'Owner', feeRequired: false, feeLabel: '', paymentInstructions: '' },
        players: [{ name: 'Amit Shah', role: 'WK', phone: '+919876500001', email: null, status: 'APPROVED' }],
      });
      case 'rpc/import_tournament_players': {
        if (server.failImport) return reply({ message: 'Registration settings unavailable' }, 400);
        const sent = body();
        server.imports.push(sent);
        return reply({ batchId: 'batch', imported: sent.p_rows.length - 1, skipped: [{ row: sent.p_rows[0].row, reason: 'ALREADY_REGISTERED' }] });
      }
      default: return undefined;
    }
  });
  await page.goto(`/wricket/tournament/${TOURNAMENT}/import`);
  return server;
}

async function choose(page: Page, button: string, file: { name: string; mimeType: string; buffer: Buffer }) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: button, exact: true }).click();
  await (await chooser).setFiles(file);
}
const workbook = (rows: unknown[][]) => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return { name: 'club players.xlsx', mimeType: XLSX_MIME, buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer };
};
const rows = [
  ['Name', 'Skill', 'Email', 'Phone'], ['Ravi Kumar', 'Bowler', 'ravi@example.com', 9876500002], ['Younger Shah', 'Batter', '', 9876500001],
  ['Skip Me', 'Keeper', '', 9876500004], ['amit shah', 'WK', '', '9876500001'], ['Dev', 'AR', '', '9876500009'], ['Coach', 'Coach', '', '9876500005'],
];

test('reviews a file, imports the chosen players and reports the result', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const server = await openImport(page);
  await expect(page.getByText('Add players in one go.', { exact: true })).toBeVisible({ timeout: 45_000 });
  await page.screenshot({ path: info.outputPath('1-start.png'), fullPage: true });

  await choose(page, 'Choose file', workbook(rows));
  await expect(page.getByRole('button', { name: 'Import 3 players', exact: true })).toBeVisible();
  await expect(page.getByText('Check: Another player has the same phone number', { exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Import Skip Me, row 4', exact: true }).click();
  await page.screenshot({ path: info.outputPath('2-preview.png'), fullPage: true });
  await page.getByRole('radio', { name: 'Needs fixing, 1', exact: true }).click();
  await expect(page.getByText('Use Batter, Bowler, All-rounder or Wicketkeeper', { exact: true })).toBeVisible();
  await page.getByRole('radio', { name: 'Backed out, 1', exact: true }).click();
  await expect(page.getByText('Backed out. Use Replace or Reinstate in the app', { exact: true })).toBeVisible();

  server.failImport = true;
  await page.getByRole('button', { name: 'Import 2 players', exact: true }).click();
  await expect(page.getByText('Players not imported', { exact: true })).toBeVisible();
  server.failImport = false;
  await page.getByRole('button', { name: 'Import 2 players', exact: true }).click();
  await expect(page.getByText('1 player imported.', { exact: true })).toBeVisible();
  await expect(page.getByText('1 player skipped', { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('3-result.png'), fullPage: true });

  expect(server.imports).toEqual([{
    p_tournament_id: TOURNAMENT, p_source: 'SIMPLE', p_template_tournament_id: null, p_file_name: 'club players.xlsx',
    p_rows: [
      { row: 2, name: 'Ravi Kumar', role: 'BOWL', phone: '+919876500002', email: 'ravi@example.com' },
      { row: 3, name: 'Younger Shah', role: 'BAT', phone: '+919876500001', email: null },
    ],
  }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});

test('downloads a template that imports here but not into another tournament', async ({ page }) => {
  const server = await openImport(page);
  const waiting = page.waitForEvent('download', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Download template', exact: true }).click({ timeout: 45_000 });
  const download = await waiting;
  expect(download.suggestedFilename()).toBe('SportStage-Winter-Cup-players.xlsx');
  const book = XLSX.read(await readFile(await download.path()));
  XLSX.utils.sheet_add_aoa(book.Sheets.Players, [['Ravi Kumar', 'Bowler', '', '9876500002']], { origin: 'A3' });
  const file = () => ({ name: 'filled.xlsx', mimeType: XLSX_MIME, buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer });

  await choose(page, 'Choose file', file());
  await expect(page.getByRole('button', { name: 'Import 1 player', exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Already registered, 1', exact: true })).toBeVisible();
  book.Sheets._meta.B1.v = '00000000-0000-4000-8000-0000000000b9';
  await choose(page, 'Choose another file', file());
  await expect(page.getByText('Template for another tournament', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Import/ })).toHaveCount(0);
  await choose(page, 'Choose another file', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  await expect(page.getByText('File not read', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Choose file', exact: true })).toBeVisible();
  expect(server.imports).toEqual([]);
});

test('stays closed without the flag or organiser access', async ({ page, context }) => {
  await openImport(page, { flagEnabled: false });
  await expect(page.getByText('Player import is unavailable', { exact: true })).toBeVisible({ timeout: 45_000 });
  const stranger = await context.newPage();
  await context.unrouteAll();
  await openImport(stranger, { access: null });
  await expect(stranger.getByText('Organiser access required', { exact: true })).toBeVisible({ timeout: 45_000 });
});
