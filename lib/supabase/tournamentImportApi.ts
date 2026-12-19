import { identityName } from '@/lib/wricket/registrationImport/details';
import type { ExistingRegistration, ImportFile, ImportIssueCode, ImportPlayer, TemplateData } from '@/lib/wricket/registrationImport/types';
import { getSupabaseClient } from './client';
import { readPages } from './readPages';

export interface ImportResult {
  batchId: string;
  imported: number;
  skipped: { row: number; reason: ImportIssueCode }[];
}

interface ExistingRow {
  contact_phone: string;
  contact_phone_e164: string | null;
  contact_email: string | null;
  identity_name: string;
  status: string;
  players: { display_name: string } | { display_name: string }[] | null;
}

/** A renamed or claimed player is known by both the registered and the current name. */
export function existingRegistrations(rows: ExistingRow[]): ExistingRegistration[] {
  return rows.flatMap(row => {
    const person = { phone: row.contact_phone_e164 ?? row.contact_phone, email: row.contact_email, status: row.status };
    const current = (Array.isArray(row.players) ? row.players[0] : row.players)?.display_name;
    return current && identityName(current) !== row.identity_name
      ? [{ ...person, name: row.identity_name }, { ...person, name: current }]
      : [{ ...person, name: row.identity_name }];
  });
}

export const tournamentImportApi = {
  async template(tournamentId: string): Promise<TemplateData> {
    const { data, error } = await getSupabaseClient().rpc('get_tournament_import_template', { p_tournament_id: tournamentId });
    if (error) throw error;
    return data as TemplateData;
  },
  async existing(tournamentId: string): Promise<ExistingRegistration[]> {
    return existingRegistrations(await readPages<ExistingRow>((start, end) => getSupabaseClient()
      .from('tournament_player_registrations')
      .select('contact_phone,contact_phone_e164,contact_email,identity_name,status,players!player_id(display_name)')
      .eq('tournament_id', tournamentId).order('id').range(start, end)));
  },
  /** Safe to retry: players saved by an earlier attempt come back as already registered. */
  async importPlayers(tournamentId: string, file: ImportFile, fileName: string, players: ImportPlayer[]): Promise<ImportResult> {
    const { data, error } = await getSupabaseClient().rpc('import_tournament_players', {
      p_tournament_id: tournamentId, p_rows: players, p_source: file.source,
      p_template_tournament_id: file.templateTournamentId, p_file_name: fileName,
    });
    if (error) throw error;
    return data as ImportResult;
  },
};
