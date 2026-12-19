import type { PlayerRole } from '@/lib/wricket/domain/types';
import type { ImportPlayer } from '@/lib/wricket/registrationImport/types';
import { getSupabaseClient } from './client';
import { readPages } from './readPages';

/** Organiser-only facts that the shared applications query leaves out. */
export interface PlayerChangeDetails {
  id: string;
  source: string;
  contact_email: string | null;
  backout_reason: string | null;
  replaces_registration_id: string | null;
}
export type PlayerDetails = Omit<ImportPlayer, 'row'>;
export interface ClaimableRegistration {
  registration_id: string;
  tournament_id: string;
  tournament_name: string;
  start_date: string | null;
  player_name: string;
  playing_role: PlayerRole;
}

async function call<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await getSupabaseClient().rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}
const playerArgs = (player: PlayerDetails) => ({ p_name: player.name, p_role: player.role, p_phone: player.phone, p_email: player.email });

export const tournamentPlayerChangesApi = {
  details: (tournamentId: string) => readPages<PlayerChangeDetails>((start, end) => getSupabaseClient()
    .from('tournament_player_registrations').select('id,source,contact_email,backout_reason,replaces_registration_id')
    .eq('tournament_id', tournamentId).order('id').range(start, end)),
  update: (registrationId: string, player: PlayerDetails) =>
    call<void>('update_imported_player_registration', { p_registration_id: registrationId, ...playerArgs(player) }),
  backOut: (registrationId: string, reason: string) =>
    call<void>('back_out_tournament_player', { p_registration_id: registrationId, p_reason: reason.trim() || null }),
  reinstate: (registrationId: string) => call<void>('reinstate_tournament_player', { p_registration_id: registrationId }),
  replaceWithPoolPlayer: (backedOutId: string, replacementId: string) =>
    call<string>('replace_tournament_player', { p_backed_out_registration_id: backedOutId, p_replacement_registration_id: replacementId }),
  replaceWithNewPlayer: (backedOutId: string, player: PlayerDetails) =>
    call<string>('replace_tournament_player', { p_backed_out_registration_id: backedOutId, ...playerArgs(player) }),
  claimable: async () => await call<ClaimableRegistration[] | null>('list_my_claimable_registrations') ?? [],
  claim: (registrationId: string) => call<string>('claim_imported_registration', { p_registration_id: registrationId }),
};
