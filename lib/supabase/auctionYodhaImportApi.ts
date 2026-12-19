import type { PlayerRole } from '@/lib/wricket/domain/types';
import { getSupabaseClient } from './client';

export interface AuctionSummary {
  auctionId: string;
  auctionName: string;
  teamCount: number;
  tournamentId: string;
  tournamentName: string;
  date: string | null;
  venue: string | null;
  importedElsewhere: boolean;
}

export type AuctionPlayerStatus = 'NEW' | 'ASSIGN' | 'MOVE' | 'UNCHANGED' | 'INVALID_NAME' | 'INVALID_ROLE' | 'INVALID_PHONE' | 'INVALID_EMAIL'
  | 'EDITED_HERE' | 'TEAM_PLAYED' | 'BACKED_OUT' | 'NOT_APPROVED' | 'DUPLICATE' | 'EXCLUDED';

export interface AuctionPlayer {
  id: string;
  teamId: string;
  status: AuctionPlayerStatus;
  name: string;
  role: PlayerRole | '';
  phone: string;
  email: string;
  isCaptain: boolean;
  isIcon: boolean;
  /** The SportStage team this player is in now. */
  currentTeam: string | null;
}

export interface AuctionPreview {
  tournamentName: string;
  squadVersion: number;
  blockers: string[];
  teams: { id: string; name: string; linkedTeamId: string | null; targetTeamId: string | null }[];
  availableTeams: { id: string; name: string }[];
  players: AuctionPlayer[];
  removed: { name: string; team: string }[];
}

/** Sent with every preview and import; AuctionYodha data itself is always read by the server. */
export interface AuctionChoices {
  /** AuctionYodha team ID to an existing SportStage team. Other teams are created. */
  teams: Record<string, string>;
  players: Record<string, { name?: string; role?: PlayerRole; phone?: string; email?: string; excluded?: boolean }>;
}

export interface AuctionImportResult {
  teamsCreated: number;
  imported: number;
  assigned: number;
  moved: number;
  unchanged: number;
  skipped: { id: string; name: string; reason: AuctionPlayerStatus }[];
}

export class AuctionImportError extends Error {
  override name = 'AuctionImportError';
  constructor(message: string, readonly code?: string) { super(message); }
}

async function invoke<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await getSupabaseClient().functions.invoke('auction-yodha-import', { body });
  if (!error) return data as T;
  // FunctionsHttpError keeps the response with our { error, code } body.
  const response = (error as { context?: Response }).context;
  const payload = typeof response?.json === 'function'
    ? await response.json().catch(() => undefined) as { error?: string; code?: string } | undefined : undefined;
  throw new AuctionImportError(payload?.error ?? 'Could not reach AuctionYodha import. Check your connection and try again.', payload?.code);
}

export const auctionYodhaImportApi = {
  list: (tournamentId: string) => invoke<{ linked: boolean; auctions: AuctionSummary[] }>({ action: 'list', tournamentId }),
  preview: (tournamentId: string, auctionId: string, choices: AuctionChoices) =>
    invoke<AuctionPreview>({ action: 'preview', tournamentId, auctionId, ...choices }),
  /** Safe to retry: players saved by an earlier attempt come back as unchanged. */
  import: (tournamentId: string, auctionId: string, squadVersion: number, choices: AuctionChoices) =>
    invoke<AuctionImportResult>({ action: 'import', tournamentId, auctionId, squadVersion, ...choices }),
};
