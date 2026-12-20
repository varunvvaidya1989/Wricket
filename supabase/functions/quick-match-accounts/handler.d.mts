export interface QuickMatchContact { contact_id: string; phone: string; display_name: string }
export interface QuickMatchAccountStore {
  claim(limit: number): Promise<QuickMatchContact[]>;
  resolve(contactId: string): Promise<string>;
  fail(contactId: string, code: string): Promise<unknown>;
  createAccount(contact: QuickMatchContact): Promise<boolean>;
}
export function createQuickMatchAccountsHandler(deps: {
  store: QuickMatchAccountStore | null; secret: string | null; log?: (event: string, fields: Record<string, unknown>) => void;
}): (request: Request) => Promise<Response>;
export function createQuickMatchAccountStore(client: unknown): QuickMatchAccountStore;
