import type { CellObject, WorkBook, WorkSheet } from 'xlsx';

import { parseHeader, type ImportColumn } from './details';
import { ImportFileError, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, TEMPLATE_VERSION, type ImportFile, type RawImportRow, type TemplateData } from './types';

// The parser is large, so it loads only when a file is read or built.
const loadXlsx = () => import('xlsx');

const META_SHEET = '_meta';
const INFO_SHEET = 'Tournament';
const PLAYERS_SHEET = 'Players';
const REGISTERED = 'Registered';
const HEADER_SEARCH_ROWS = 20;
const SKILL_NAMES = { BAT: 'Batter', BOWL: 'Bowler', AR: 'All-rounder', WK: 'Wicketkeeper' } as const;

const cellText = (cell: CellObject | undefined) =>
  !cell || cell.v == null || cell.t === 'e' ? '' : String(cell.v).trim();

/** Filled cells only: a formatted but empty sheet can claim a million rows. */
function sheetRows(xlsx: typeof import('xlsx'), sheet: WorkSheet): [number, Map<number, string>][] {
  const rows = new Map<number, Map<number, string>>();
  for (const address of Object.keys(sheet)) {
    if (address.startsWith('!')) continue;
    const text = cellText(sheet[address] as CellObject);
    if (!text) continue;
    const { r, c } = xlsx.utils.decode_cell(address);
    const row = rows.get(r) ?? new Map<number, string>();
    rows.set(r, row.set(c, text));
  }
  return [...rows].sort(([a], [b]) => a - b);
}

function findHeader(rows: [number, Map<number, string>][]) {
  let best = new Map<ImportColumn, number>();
  for (const [index, cells] of rows.slice(0, HEADER_SEARCH_ROWS)) {
    const columns = new Map<ImportColumn, number>();
    for (const [position, text] of [...cells].sort(([a], [b]) => a - b)) {
      const column = parseHeader(text);
      if (column && !columns.has(column)) columns.set(column, position);
    }
    if (columns.has('name') && columns.has('skill') && columns.has('phone')) return { index, columns };
    if (columns.size > best.size) best = columns;
  }
  const missing = ([['name', 'Name'], ['skill', 'Skill'], ['phone', 'Phone']] as const)
    .filter(([column]) => !best.has(column)).map(([, label]) => label);
  throw new ImportFileError(missing.length < 3
    ? `Add the missing column: ${missing.join(', ')}.`
    : 'The first row needs the column names Name, Skill, Email and Phone.');
}

function readMeta(workbook: WorkBook) {
  const sheet = workbook.Sheets[META_SHEET];
  if (!sheet) return null;
  const version = Number(cellText(sheet.B2));
  if (version > TEMPLATE_VERSION) throw new ImportFileError('This template is from a newer version of the app. Update the app and try again.');
  return cellText(sheet.B1).toLowerCase() || null;
}

export async function readImportFile(bytes: Uint8Array, fileName: string): Promise<ImportFile> {
  if (bytes.length === 0) throw new ImportFileError('This file is empty.');
  if (bytes.length > MAX_IMPORT_BYTES) throw new ImportFileError('Choose a file smaller than 2 MB.');
  const isXlsx = bytes[0] === 0x50 && bytes[1] === 0x4b; // zip signature
  if (!isXlsx && !/\.csv$/i.test(fileName)) {
    throw new ImportFileError('Choose an .xlsx or .csv file without a password. Save older .xls files as .xlsx first.');
  }
  const xlsx = await loadXlsx();
  let workbook: WorkBook;
  try {
    // raw keeps CSV phone numbers as typed, including + and leading zeros.
    workbook = xlsx.read(bytes, { type: 'array', raw: true, codepage: 65001, cellFormula: false, cellHTML: false });
  } catch {
    throw new ImportFileError('This file could not be read. Save it again as .xlsx and retry.');
  }
  const templateTournamentId = readMeta(workbook);
  const sheet = workbook.Sheets[PLAYERS_SHEET] ?? workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new ImportFileError('This file has no sheets.');

  const filled = sheetRows(xlsx, sheet);
  if (!filled.length) throw new ImportFileError('This file has no players.');
  const { index: headerIndex, columns } = findHeader(filled);
  const rows: RawImportRow[] = [];
  for (const [index, cells] of filled) {
    if (index <= headerIndex) continue;
    const value = (column: ImportColumn) => cells.get(columns.get(column) ?? -1) ?? '';
    const row = { row: index + 1, name: value('name'), skill: value('skill'), email: value('email'), phone: value('phone') };
    if (!row.name && !row.skill && !row.email && !row.phone) continue;
    rows.push({ ...row, prefilled: !!templateTournamentId && value('status').toLowerCase() === REGISTERED.toLowerCase() });
  }
  if (!rows.length) throw new ImportFileError('This file has no players.');
  return {
    source: templateTournamentId ? 'TEMPLATE' : 'SIMPLE',
    templateTournamentId,
    templateIdMissing: !templateTournamentId && workbook.SheetNames.includes(INFO_SHEET) && workbook.SheetNames.includes(PLAYERS_SHEET),
    rows,
  };
}

export async function buildTemplateWorkbook(data: TemplateData, generatedAt = new Date()): Promise<Uint8Array> {
  const xlsx = await loadXlsx();
  const { tournament } = data;
  const info: [string, string | number][] = [
    ['Tournament', tournament.name],
    ['Dates', [tournament.startDate, tournament.endDate].filter(Boolean).join(' to ')],
    ['Venue', tournament.venue ?? ''],
    ['Format', tournament.format],
    ['Overs', tournament.settings.overs ?? ''],
    ['Teams', tournament.plannedTeamCount ?? ''],
    ['Players per team', tournament.playersPerTeam ?? ''],
    ['Entry fee', tournament.feeRequired ? tournament.feeLabel : 'No fee'],
    ['Payment instructions', tournament.feeRequired ? tournament.paymentInstructions : ''],
    ['Organiser', tournament.organiserName],
    ['Downloaded', generatedAt.toISOString().slice(0, 10)],
  ];
  const infoSheet = xlsx.utils.aoa_to_sheet([
    ...info.filter(([, value]) => value !== ''),
    [],
    ['How to add players'],
    ['1. Open the Players sheet and add one player per row below the registered players.'],
    ['2. Name, Skill and Phone are required. Email is optional.'],
    [`3. Skill is one of: ${Object.values(SKILL_NAMES).join(', ')}.`],
    ['4. Phone is a 10-digit Indian mobile number, or + and the country code.'],
    ['5. Leave Status blank for new players. Change registered players in the app, not here.'],
    ['6. Save the file and choose Import players in SportStage.'],
  ]);
  infoSheet['!cols'] = [{ wch: 22 }, { wch: 50 }];
  infoSheet['!protect'] = {};

  const playersSheet = xlsx.utils.aoa_to_sheet([
    ['Name', 'Skill', 'Email', 'Phone', 'Status'],
    ...data.players.map(player => [player.name, SKILL_NAMES[player.role], player.email ?? '', player.phone, REGISTERED]),
  ]);
  playersSheet['!cols'] = [{ wch: 28 }, { wch: 16 }, { wch: 30 }, { wch: 20 }, { wch: 14 }];
  // Text format keeps + and leading zeros when organisers type phone numbers.
  const lastRow = data.players.length + MAX_IMPORT_ROWS;
  for (let r = 1; r <= lastRow; r += 1) {
    const address = xlsx.utils.encode_cell({ r, c: 3 });
    playersSheet[address] = { ...(playersSheet[address] ?? { t: 'z' }), z: '@' };
  }
  playersSheet['!ref'] = xlsx.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: lastRow, c: 4 } });

  const metaSheet = xlsx.utils.aoa_to_sheet([
    ['tournament_id', tournament.id], ['template_version', TEMPLATE_VERSION], ['generated_at', generatedAt.toISOString()],
  ]);
  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, infoSheet, INFO_SHEET);
  xlsx.utils.book_append_sheet(workbook, playersSheet, PLAYERS_SHEET);
  xlsx.utils.book_append_sheet(workbook, metaSheet, META_SHEET);
  workbook.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 0 }, { Hidden: 2 }] };
  return new Uint8Array(xlsx.write(workbook, { type: 'array', bookType: 'xlsx', compression: true, sheetStubs: true }) as ArrayBuffer);
}
