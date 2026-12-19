import type { PlayerRole } from '@/lib/wricket/domain/types';

export const MAX_IMPORT_ROWS = 500;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
export const TEMPLATE_VERSION = 1;

/** Cell text exactly as entered. `row` is the row number shown in Excel. */
export interface RawImportRow {
  row: number;
  name: string;
  skill: string;
  email: string;
  phone: string;
  /** Pre-filled by the SportStage template for someone already registered. */
  prefilled: boolean;
}

export interface ImportFile {
  source: 'SIMPLE' | 'TEMPLATE';
  templateTournamentId: string | null;
  /** Looks like our template, but its hidden tournament ID was removed. */
  templateIdMissing: boolean;
  rows: RawImportRow[];
}

/** Row payload for the import_tournament_players RPC. */
export interface ImportPlayer {
  row: number;
  name: string;
  role: PlayerRole;
  phone: string;
  email: string | null;
}

/** Any earlier registration in the tournament, whatever its status. */
export interface ExistingRegistration {
  name: string;
  phone: string;
  email?: string | null;
  status: string;
}

export type ImportIssueCode = 'INVALID_NAME' | 'INVALID_ROLE' | 'INVALID_PHONE' | 'INVALID_EMAIL'
  | 'DUPLICATE_IN_FILE' | 'ALREADY_REGISTERED' | 'BACKED_OUT' | 'EDITED_PREFILLED';
export type ImportWarningCode = 'SHARED_PHONE' | 'POSSIBLE_DUPLICATE';

export interface ReadyRow { player: ImportPlayer; warnings: ImportWarningCode[] }
export interface SkippedRow { row: number; name: string; reason: ImportIssueCode }
export interface ImportPreview {
  ready: ReadyRow[];
  alreadyRegistered: SkippedRow[];
  backedOut: SkippedRow[];
  duplicateInFile: SkippedRow[];
  errors: SkippedRow[];
}

/** Result of the get_tournament_import_template RPC. */
export interface TemplateData {
  templateVersion: number;
  tournament: {
    id: string; name: string; format: string; startDate: string; endDate: string | null; venue: string | null;
    settings: { overs: number | null }; plannedTeamCount: number | null; playersPerTeam: number | null;
    organiserName: string; feeRequired: boolean; feeLabel: string; paymentInstructions: string;
  };
  players: { name: string; role: PlayerRole; phone: string; email: string | null; status: string }[];
}

/** A problem with the whole file; the message can be shown to the organiser. */
export class ImportFileError extends Error {
  override name = 'ImportFileError';
}
