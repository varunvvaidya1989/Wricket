export interface AuctionSquads {
  contractVersion?: number;
  tournament: { id: string; name: string };
  auction: { id: string; name: string };
  squadVersion: number;
  teams: { id: string; name: string; color: string | null; logoUrl: string | null; players: {
    id: string; name: string; phone: string | null; email: string | null; role: string | null; tags: string[]; isCaptain: boolean; isIcon: boolean;
  }[] }[];
}
export interface AuctionImportUser {
  id: string; email?: string; email_confirmed_at?: string | null; phone?: string; phone_confirmed_at?: string | null;
}
export interface AuctionImportStore {
  getUser(token: string): Promise<AuctionImportUser | null>;
  context(actor: string, tournament: string, externalIds: string[]): Promise<any>;
  preview(actor: string, tournament: string, squads: unknown): Promise<any>;
  import(actor: string, tournament: string, squads: unknown): Promise<any>;
}
export type AuctionYodhaClient = (body: Record<string, unknown>) => Promise<any>;
export class ImportError extends Error { constructor(status: number, code: string, message: string); status: number; code: string }
export function playingRole(role: string | null, tags?: string[]): 'BAT' | 'BOWL' | 'AR' | 'WK' | null;
export function verifiedContact(user: AuctionImportUser): { email?: string; phone?: string };
export function mergeChoices(squads: AuctionSquads, choices: { teams?: unknown; players?: unknown }): any;
export function createAuctionYodhaClient(config: { url?: string; secret?: string; fetch: typeof fetch }): AuctionYodhaClient | null;
export function createAuctionYodhaImportHandler(deps: {
  store: AuctionImportStore | null; provider: AuctionYodhaClient | null; log?: (event: string, fields: Record<string, unknown>) => void;
}): (request: Request) => Promise<Response>;
export function createAuctionImportStore(client: unknown): AuctionImportStore;
