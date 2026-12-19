import { cleanName, identityName, parseSkill, toImportPhone } from './details';
import {
  ImportFileError, MAX_IMPORT_ROWS,
  type ExistingRegistration, type ImportIssueCode, type ImportPlayer, type ImportPreview, type ImportWarningCode, type RawImportRow,
} from './types';

export const IMPORT_ISSUE_MESSAGES: Record<ImportIssueCode, string> = {
  INVALID_NAME: 'Enter a name between 2 and 80 characters',
  INVALID_ROLE: 'Use Batter, Bowler, All-rounder or Wicketkeeper',
  INVALID_PHONE: 'Enter a 10-digit Indian mobile number, or + and the country code',
  INVALID_EMAIL: 'Enter a valid email address or leave it blank',
  DUPLICATE_IN_FILE: 'Same name and phone as an earlier row',
  ALREADY_REGISTERED: 'Already registered in this tournament',
  BACKED_OUT: 'Backed out. Use Replace or Reinstate in the app',
  EDITED_PREFILLED: 'Registered players are edited in the app. To add a new player, clear the Status cell',
};
export const IMPORT_WARNING_MESSAGES: Record<ImportWarningCode, string> = {
  SHARED_PHONE: 'Another player has the same phone number',
  POSSIBLE_DUPLICATE: 'Another player has the same name or email',
};

const phoneKey = (phone: string) => toImportPhone(phone) ?? phone.replace(/[^0-9+]/g, '');
const personKey = (name: string, phone: string) => `${phoneKey(phone)}|${identityName(name)}`;

export function toPlayer(raw: RawImportRow): ImportPlayer | ImportIssueCode {
  const name = cleanName(raw.name);
  const role = parseSkill(raw.skill);
  const phone = toImportPhone(raw.phone);
  const email = raw.email.trim().toLowerCase();
  const nameLength = [...name].length;
  if (nameLength < 2 || nameLength > 80) return 'INVALID_NAME';
  if (!role) return 'INVALID_ROLE';
  if (!phone) return 'INVALID_PHONE';
  if (email && (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) return 'INVALID_EMAIL';
  return { row: raw.row, name, role, phone, email: email || null };
}

/** Sorts rows for the preview. The server repeats these checks when importing. */
export function validateImportRows(rows: RawImportRow[], existing: ExistingRegistration[]): ImportPreview {
  const preview: ImportPreview = { ready: [], alreadyRegistered: [], backedOut: [], duplicateInFile: [], errors: [] };
  const registered = new Map(existing.map(person => [personKey(person.name, person.phone), person.status]));
  const seen = new Set<string>();

  for (const raw of rows) {
    const skip = (list: 'alreadyRegistered' | 'backedOut' | 'duplicateInFile' | 'errors', reason: ImportIssueCode) =>
      preview[list].push({ row: raw.row, name: cleanName(raw.name), reason });
    const key = personKey(raw.name, raw.phone);
    const status = registered.get(key);
    // A registered person may have an older phone format that a new row could not use.
    const player = raw.prefilled && status ? null : toPlayer(raw);

    if (raw.prefilled && !status) skip('errors', 'EDITED_PREFILLED');
    else if (typeof player === 'string') skip('errors', player);
    else if (seen.has(key)) skip('duplicateInFile', 'DUPLICATE_IN_FILE');
    else {
      seen.add(key);
      if (status === 'BACKED_OUT') skip('backedOut', 'BACKED_OUT');
      else if (status || !player) skip('alreadyRegistered', 'ALREADY_REGISTERED');
      else preview.ready.push({ player, warnings: [] });
    }
  }
  if (rows.length - preview.alreadyRegistered.length - preview.backedOut.length > MAX_IMPORT_ROWS) {
    throw new ImportFileError(`Import at most ${MAX_IMPORT_ROWS} new players at a time. Split the file and try again.`);
  }

  // Everyone left is a different person, so a match on one detail is only a warning.
  const phones = new Map<string, number>();
  const names = new Map<string, number>();
  const emails = new Map<string, number>();
  const count = (map: Map<string, number>, value: string) => map.set(value, (map.get(value) ?? 0) + 1);
  for (const person of [...existing, ...preview.ready.map(ready => ready.player)]) {
    count(phones, phoneKey(person.phone));
    count(names, identityName(person.name));
    if (person.email) count(emails, person.email.trim().toLowerCase());
  }
  const shared = (map: Map<string, number>, value: string) => (map.get(value) ?? 0) > 1;
  for (const { player, warnings } of preview.ready) {
    if (shared(phones, player.phone)) warnings.push('SHARED_PHONE');
    if (shared(names, identityName(player.name)) || (player.email && shared(emails, player.email))) warnings.push('POSSIBLE_DUPLICATE');
  }
  return preview;
}
