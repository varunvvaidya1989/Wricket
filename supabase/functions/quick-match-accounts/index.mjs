import { createSupabaseDeps } from '../_shared/streaming/runtime.mjs';
import { createQuickMatchAccountsHandler, createQuickMatchAccountStore } from './handler.mjs';

const { service } = createSupabaseDeps();
globalThis.Deno.serve(createQuickMatchAccountsHandler({
  store: service ? createQuickMatchAccountStore(service) : null,
  secret: globalThis.Deno.env.get('QUICK_MATCH_ACCOUNTS_SECRET') || null,
  log: (event, fields) => console.warn(event, JSON.stringify(fields)),
}));
