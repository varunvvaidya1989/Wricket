import { expect, test, type Page } from '@playwright/test';
import { ACCOUNT, fakeSupabase, TOURNAMENT } from './fakeSupabase';

// Real screens; the faked server keeps just enough state to show each change.
const TEAM = '00000000-0000-4000-8000-0000000000c1';
const created = '2026-12-01T00:00:00Z';
const registration = (id: string, name: string, extra: object = {}) => ({
  id, tournament_id: TOURNAMENT, account_id: null as string | null, player_id: `player-${id}`, playing_role: 'BAT', contact_phone: '+919876500001', applicant_note: '',
  status: 'APPROVED', payment_status: 'NOT_REQUIRED', payment_required: false, created_at: created, players: { display_name: name }, custom_answers: {},
  source: 'IMPORT', contact_email: null as string | null, backout_reason: null as string | null, replaces_registration_id: null as string | null, ...extra,
});
const allocation = (id: string) => ({ registration_id: id, player_id: `player-${id}`, team_id: TEAM, captain_label: false, icon_label: false });

async function openServer(page: Page, flagEnabled = true) {
  const state = {
    rows: [registration('r1', 'Amit Shah'), registration('r2', 'Ravi Kumar'), registration('r3', 'Self Joined', { source: 'SELF', account_id: 'someone' })],
    allocations: [allocation('r1')], claimed: false, fail: '', calls: [] as [string, Record<string, unknown>][],
    claimable: [{ registration_id: 'c1', tournament_id: TOURNAMENT, tournament_name: 'Winter Cup', start_date: '2027-01-10', player_name: 'Owner Player', playing_role: 'AR' }],
  };
  const find = (id: unknown) => state.rows.find(row => row.id === id)!;
  await fakeSupabase(page, () => flagEnabled, ({ path, url, body, reply }) => {
    const change = (apply: (sent: any) => unknown) => {
      if (state.fail) return reply({ message: state.fail }, 400);
      const sent = body();
      state.calls.push([path.replace('rpc/', ''), sent]);
      return reply(apply(sent) ?? null);
    };
    switch (path) {
      case 'tournaments': return reply([{ id: TOURNAMENT, created_by: ACCOUNT, source_local_id: null, name: 'Winter Cup', format: 'TURF', start_date: '2027-01-10', created_at: created, points_win: 2, points_tie: 1, points_loss: 0, points_no_result: 1 }]);
      case 'teams': return reply([{ id: TEAM, source_local_id: null, tournament_id: TOURNAMENT, name: 'Pune Kings', short_name: 'PK', color_hex: '#336699', logo_url: null, created_at: created }]);
      case 'rpc/get_cricket_tournament_access': return reply('OWNER');
      case 'tournament_registration_settings': return reply([{ tournament_id: TOURNAMENT, entry_mode: 'PLAYER_POOL', published_at: created, registration_open: true, fee_required: false, fee_label: '', payment_instructions: '' }]);
      case 'tournament_player_registrations': return reply(!url.searchParams.has('account_id') ? state.rows : state.claimed
        ? [{ id: 'c1', tournament_id: TOURNAMENT, status: 'APPROVED', payment_status: 'NOT_REQUIRED', created_at: created, tournaments: { name: 'Winter Cup' } }] : []);
      case 'tournament_player_allocations': return reply(state.allocations);
      case 'rpc/back_out_tournament_player': return change(sent => { Object.assign(find(sent.p_registration_id), { status: 'BACKED_OUT', backout_reason: sent.p_reason }); });
      case 'rpc/reinstate_tournament_player': return change(sent => { Object.assign(find(sent.p_registration_id), { status: 'APPROVED', backout_reason: null }); });
      case 'rpc/update_imported_player_registration': return change(sent => { Object.assign(find(sent.p_registration_id), { players: { display_name: sent.p_name }, contact_phone: sent.p_phone }); });
      case 'rpc/replace_tournament_player': return change(sent => {
        const id = sent.p_replacement_registration_id ?? 'r9';
        if (id === 'r9') state.rows.push(registration(id, sent.p_name));
        find(id).replaces_registration_id = sent.p_backed_out_registration_id;
        state.allocations = [...state.allocations.filter(item => item.registration_id !== sent.p_backed_out_registration_id), allocation(id)];
        return id;
      });
      case 'rpc/list_my_claimable_registrations': return reply(state.claimable);
      case 'rpc/claim_imported_registration': return change(() => { state.claimed = true; return 'c1'; });
      default: return undefined;
    }
  });
  return state;
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const visible = (page: Page, text: string) => expect(page.getByText(text, { exact: true }).first()).toBeVisible();

async function openRegistrations(page: Page) {
  await page.goto(`/wricket/tournament/${TOURNAMENT}?tab=settings`);
  await page.getByText('Registrations', { exact: true }).first().click({ timeout: 45_000 });
}

test('marks backouts, then reinstates or replaces players', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const server = await openServer(page);
  await openRegistrations(page);
  await expect(button(page, 'Import players')).toBeVisible({ timeout: 30_000 });

  await button(page, 'Mark Amit Shah backed out').click();
  await visible(page, 'Amit Shah leaves Pune Kings. Their place stays vacant until you replace or reinstate them.');
  await page.getByLabel('Reason (optional, not shown to players)').fill('Injured');
  server.fail = 'Assign another captain before this player backs out';
  await button(page, 'Confirm backout for Amit Shah').click();
  await visible(page, server.fail);
  server.fail = '';
  await button(page, 'Confirm backout for Amit Shah').click();
  await visible(page, 'Vacant place in Pune Kings');
  await visible(page, 'Reason: Injured');

  await button(page, 'Reinstate Amit Shah').click();
  await expect(button(page, 'Mark Amit Shah backed out')).toBeVisible();
  await button(page, 'Mark Amit Shah backed out').click();
  await button(page, 'Confirm backout for Amit Shah').click();

  await button(page, 'Replace Amit Shah').click();
  await button(page, 'Choose Ravi Kumar, Batter').click();
  await page.screenshot({ path: info.outputPath('1-replace.png'), fullPage: true });
  server.fail = 'Replacements close once the team starts its first match';
  await button(page, 'Replace Amit Shah with Ravi Kumar').click();
  await visible(page, server.fail);
  server.fail = '';
  await button(page, 'Replace Amit Shah with Ravi Kumar').click();
  await visible(page, 'Replaced by Ravi Kumar');
  await expect(button(page, 'Reinstate Amit Shah')).toHaveCount(0);

  // The replacement can back out too, and a new player can take the place.
  await button(page, 'Mark Ravi Kumar backed out').click();
  await button(page, 'Confirm backout for Ravi Kumar').click();
  await button(page, 'Replace Ravi Kumar').click();
  await button(page, 'Add a new player instead').click();
  await page.getByLabel('Player name').fill('New Person');
  await button(page, 'Add and replace Ravi Kumar').click();
  await visible(page, 'Enter a 10-digit Indian mobile number, or + and the country code.');
  await page.getByLabel('Phone number', { exact: true }).fill('98765 00007');
  await page.screenshot({ path: info.outputPath('2-new-player.png'), fullPage: true });
  await button(page, 'Add and replace Ravi Kumar').click();
  await visible(page, 'Replaced by New Person');

  expect(server.calls).toEqual([
    ['back_out_tournament_player', { p_registration_id: 'r1', p_reason: 'Injured' }],
    ['reinstate_tournament_player', { p_registration_id: 'r1' }],
    ['back_out_tournament_player', { p_registration_id: 'r1', p_reason: null }],
    ['replace_tournament_player', { p_backed_out_registration_id: 'r1', p_replacement_registration_id: 'r2' }],
    ['back_out_tournament_player', { p_registration_id: 'r2', p_reason: null }],
    ['replace_tournament_player', { p_backed_out_registration_id: 'r2', p_name: 'New Person', p_role: 'BAT', p_phone: '+919876500007', p_email: null }],
  ]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});

test('edits imported players but not players who registered themselves', async ({ page }) => {
  const server = await openServer(page);
  await openRegistrations(page);
  await button(page, 'Edit details for Ravi Kumar').click({ timeout: 30_000 });
  await page.getByLabel('Player name').fill('Ravi K Kumar');
  await button(page, 'Save Ravi Kumar').click();
  await expect(button(page, 'Edit details for Ravi K Kumar')).toBeVisible();
  await expect(button(page, 'Mark Self Joined backed out')).toBeVisible();
  await expect(button(page, 'Edit details for Self Joined')).toHaveCount(0);
  expect(server.calls).toEqual([['update_imported_player_registration', { p_registration_id: 'r2', p_name: 'Ravi K Kumar', p_role: 'BAT', p_phone: '+919876500001', p_email: null }]]);
});

test('hides player changes while the flag is off', async ({ page }) => {
  await openServer(page, false);
  await openRegistrations(page);
  await expect(button(page, 'Allocate Ravi Kumar')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: /backed out$|^Edit details|^Import players/ })).toHaveCount(0);
});

test('lets a player add an imported registration to their profile', async ({ page }, info) => {
  const server = await openServer(page);
  await page.goto('/wricket/my-wricket?section=applications');
  await button(page, 'I am Owner Player in Winter Cup').click({ timeout: 45_000 });
  await page.screenshot({ path: info.outputPath('3-claim.png'), fullPage: true });
  await button(page, 'Yes, I’m Owner Player').click();
  await expect(page.getByText('ADDED BY THE ORGANISER', { exact: true })).toHaveCount(0);
  // The list must reload by itself; the compiled app once ignored this refresh.
  await expect(button(page, 'View application for Winter Cup')).toBeVisible();
  expect(server.calls).toEqual([['claim_imported_registration', { p_registration_id: 'c1' }]]);
});
