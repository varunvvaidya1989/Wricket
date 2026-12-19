import { describe, expect, it, vi } from 'vitest';

import { existingRegistrations } from './tournamentImportApi';
import { templateFileName } from '@/lib/wricket/registrationImport/fileName';

vi.mock('./client', () => ({ getSupabaseClient: vi.fn() }));

const row = { contact_phone: '98765 00001', contact_phone_e164: '+919876500001', contact_email: null, identity_name: 'amit', status: 'APPROVED' };

describe('existing registrations', () => {
  it('uses the normalised phone and falls back to the phone as entered', () => {
    expect(existingRegistrations([{ ...row, players: { display_name: ' Amit ' } }, { ...row, contact_phone_e164: null, players: null }])).toEqual([
      { name: 'amit', phone: '+919876500001', email: null, status: 'APPROVED' },
      { name: 'amit', phone: '98765 00001', email: null, status: 'APPROVED' },
    ]);
  });

  it('recognises a renamed player by either name', () => {
    expect(existingRegistrations([{ ...row, players: [{ display_name: 'Amit Shah' }] }]).map(person => person.name)).toEqual(['amit', 'Amit Shah']);
  });
});

it('makes a safe template file name', () => {
  expect(templateFileName('Winter Cup / 2027: "A"')).toBe('SportStage-Winter-Cup-2027-A-players.xlsx');
  expect(templateFileName('शीतकालीन कप')).toBe('SportStage-शीतकालीन-कप-players.xlsx');
  expect(templateFileName('***')).toBe('SportStage-tournament-players.xlsx');
});
