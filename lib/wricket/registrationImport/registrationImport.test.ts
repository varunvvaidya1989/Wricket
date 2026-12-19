import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';

import { parseHeader, parseSkill, toImportPhone } from './details';
import { MAX_IMPORT_BYTES, type RawImportRow, type TemplateData } from './types';
import { validateImportRows } from './validate';
import { buildTemplateWorkbook, readImportFile } from './workbook';

const csv = (text: string) => new TextEncoder().encode(text);
const workbookBytes = (rows: unknown[][], sheet = 'Sheet1') => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), sheet);
  return new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' }));
};
const raw = (row: number, name: string, phone: string, extra: Partial<RawImportRow> = {}): RawImportRow =>
  ({ row, name, phone, skill: 'Batter', email: '', prefilled: false, ...extra });
const TOURNAMENT = '00000000-0000-4000-8000-0000000000b1';
const template: TemplateData = {
  templateVersion: 1,
  tournament: {
    id: TOURNAMENT, name: 'Winter Cup', format: 'T20', startDate: '2027-01-10', endDate: null, venue: 'Pune', settings: { overs: null },
    plannedTeamCount: 8, playersPerTeam: 11, organiserName: 'Asha', feeRequired: true, feeLabel: 'Rs 500', paymentInstructions: 'UPI',
  },
  players: [
    { name: 'Amit Shah', role: 'WK', phone: '+919876500001', email: 'amit@example.com', status: 'APPROVED' },
    { name: '=1+1', role: 'BAT', phone: '020 2555 0123', email: null, status: 'PENDING' },
  ],
};

describe('cell values', () => {
  it('reads common header and skill spellings', () => {
    expect(['Player Name', ' SKILL ', 'Playing Role', 'E-mail ID', 'Mobile No.', 'Phone Number*', 'Team'].map(parseHeader))
      .toEqual(['name', 'skill', 'skill', 'email', 'phone', 'phone', null]);
    expect(['Batsman', 'BOWL', 'all rounder', 'All-Rounder', 'Wicket-keeper', 'wk', 'Coach', ''].map(parseSkill))
      .toEqual(['BAT', 'BOWL', 'AR', 'AR', 'WK', 'WK', null, null]);
  });

  it('adds +91 only to Indian mobile numbers', () => {
    expect(['98765 43210', '09876543210', '919876543210', '+1 (202) 555-0123', '12025550123', '12345', '98765/43210/1', ''].map(toImportPhone))
      .toEqual(['+919876543210', '+919876543210', '+919876543210', '+12025550123', null, null, null, null]);
  });
});

describe('reading files', () => {
  it('reads xlsx in any column order, with a title row, number cells and gaps', async () => {
    const file = await readImportFile(workbookBytes([
      ['My club players'], ['Phone', 'Notes', 'Player name', 'Role'], [9876500001, 'x', 'Amit', 'Bat'], [], ['', 'only a note'], [9876500002, '', 'Ravi', 'Bowl'],
    ]), 'players.xlsx');
    expect(file).toEqual({ source: 'SIMPLE', templateTournamentId: null, templateIdMissing: false, rows: [
      { row: 3, name: 'Amit', skill: 'Bat', email: '', phone: '9876500001', prefilled: false },
      { row: 6, name: 'Ravi', skill: 'Bowl', email: '', phone: '9876500002', prefilled: false },
    ] });
  });

  it('keeps plus signs, leading zeros and non-English names in csv', async () => {
    const { rows } = await readImportFile(csv('Name,Skill,Email,Phone\r\n"Shah, अमित",Batter,,+12025550123\r\nJosé,WK,j@x.in,09876500001\r\n'), 'list.CSV');
    expect(rows.map(row => [row.name, row.phone])).toEqual([['Shah, अमित', '+12025550123'], ['José', '09876500001']]);
    expect((await readImportFile(csv('\uFEFFName,Skill,Phone\nअमित,Bat,9876500001'), 'bom.csv')).rows[0].name).toBe('अमित');
  });

  it('explains files it cannot use', async () => {
    const read = (bytes: Uint8Array, name = 'a.csv') => readImportFile(bytes, name);
    await expect(read(csv(''))).rejects.toThrow('empty');
    await expect(read(new Uint8Array(MAX_IMPORT_BYTES + 1))).rejects.toThrow('2 MB');
    await expect(read(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]), 'old.xls')).rejects.toThrow('.xlsx');
    await expect(read(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0]), 'broken.xlsx')).rejects.toThrow('could not be read');
    await expect(read(csv('Name,Skill\nAmit,Bat'))).rejects.toThrow('missing column: Phone');
    await expect(read(csv('a,b\n1,2'))).rejects.toThrow('column names');
    await expect(read(csv('Name,Skill,Phone\n'))).rejects.toThrow('no players');
  });
});

describe('template', () => {
  it('round-trips the tournament, registered players and added rows', async () => {
    const bytes = await buildTemplateWorkbook(template);
    const book = XLSX.read(bytes, { type: 'array', sheetStubs: true, cellNF: true });
    expect(book.SheetNames).toEqual(['Tournament', 'Players', '_meta']);
    expect(book.Workbook?.Sheets?.map(sheet => sheet.Hidden)).toEqual([0, 0, 2]);
    // SheetJS writes sheet protection but does not read it back, so check the XML.
    const infoXml = XLSX.CFB.find(XLSX.CFB.read(bytes, { type: 'array' }), '/xl/worksheets/sheet1.xml');
    expect(new TextDecoder().decode(Uint8Array.from(infoXml!.content as number[]))).toMatch(/<sheetProtection [^>]*sheet="1"/);
    expect(book.Sheets.Players.D4.z).toBe('@');
    expect(book.Sheets.Players.A3).toMatchObject({ t: 's', v: '=1+1' });
    XLSX.utils.sheet_add_aoa(book.Sheets.Players, [['Ravi', 'Bowler', '', '9876500002']], { origin: 'A4' });

    const file = await readImportFile(new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' })), 'x.xlsx');
    expect(file).toMatchObject({ source: 'TEMPLATE', templateTournamentId: TOURNAMENT });
    expect(file.rows.map(row => [row.row, row.name, row.prefilled])).toEqual([[2, 'Amit Shah', true], [3, '=1+1', true], [4, 'Ravi', false]]);
    const preview = validateImportRows(file.rows, template.players);
    expect(preview.errors).toEqual([]);
    expect(preview.alreadyRegistered.map(row => row.row)).toEqual([2, 3]);
    expect(preview.ready.map(row => row.player)).toEqual([{ row: 4, name: 'Ravi', role: 'BOWL', phone: '+919876500002', email: null }]);
  });

  it('notices a removed tournament ID and a newer template', async () => {
    const book = XLSX.read(await buildTemplateWorkbook(template), { type: 'array' });
    const bytes = () => new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' }));
    book.Sheets._meta.B2.v = 2;
    await expect(readImportFile(bytes(), 'x.xlsx')).rejects.toThrow('newer version');
    book.SheetNames.pop();
    delete book.Sheets._meta;
    book.Workbook!.Sheets!.pop();
    expect(await readImportFile(bytes(), 'x.xlsx')).toMatchObject({ source: 'SIMPLE', templateIdMissing: true });
  });
});

describe('preview', () => {
  it('separates repeats, registered, backed-out and invalid rows', () => {
    const preview = validateImportRows([
      raw(2, ' Amit\u00a0 Shah ', '9876500001', { email: ' A@X.in ' }), raw(3, 'amit shah', '+91 98765 00001'),
      raw(4, 'Ravi', '9876500002'), raw(5, 'Dev', '9876500003'), raw(6, 'X', '9876500004'),
      raw(7, 'Bad skill', '9876500004', { skill: 'Coach' }), raw(8, 'Bad phone', '123'), raw(9, 'Bad mail', '9876500004', { email: 'a@b' }),
      raw(10, 'Changed', '9876500002', { prefilled: true }),
    ], [{ name: 'RAVI', phone: '+919876500002', status: 'REJECTED' }, { name: 'Dev', phone: '+919876500003', status: 'BACKED_OUT' }]);
    expect(preview.ready).toEqual([{ player: { row: 2, name: 'Amit Shah', role: 'BAT', phone: '+919876500001', email: 'a@x.in' }, warnings: [] }]);
    expect(preview.duplicateInFile.map(row => row.row)).toEqual([3]);
    expect(preview.alreadyRegistered.map(row => row.row)).toEqual([4]);
    expect(preview.backedOut.map(row => row.row)).toEqual([5]);
    expect(preview.errors.map(row => row.reason)).toEqual(['INVALID_NAME', 'INVALID_ROLE', 'INVALID_PHONE', 'INVALID_EMAIL', 'EDITED_PREFILLED']);
  });

  it('warns about shared phones and similar people, in the file or already registered', () => {
    const { ready } = validateImportRows([
      raw(2, 'One', '9876500001'), raw(3, 'Two', '9876500001'), raw(4, 'Ravi', '9876500002'),
      raw(5, 'Three', '9876500005', { email: 'r@x.in' }), raw(6, 'Four', '9876500006'),
    ], [{ name: 'ravi', phone: '+919876500009', email: 'R@x.in', status: 'APPROVED' }]);
    expect(ready.map(row => row.warnings)).toEqual([['SHARED_PHONE'], ['SHARED_PHONE'], ['POSSIBLE_DUPLICATE'], ['POSSIBLE_DUPLICATE'], []]);
  });

  it('limits new rows to 500 without counting registered players', () => {
    const rows = Array.from({ length: 501 }, (_, i) => raw(i + 2, `Player ${i}`, String(9876500000 + i)));
    expect(() => validateImportRows(rows, [])).toThrow('at most 500');
    expect(validateImportRows(rows, [{ name: 'Player 0', phone: '+919876500000', status: 'APPROVED' }]).ready).toHaveLength(500);
  });
});
