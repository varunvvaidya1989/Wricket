import { createSupabaseDeps } from '../_shared/streaming/runtime.mjs';
import { createAuctionImportStore, createAuctionYodhaClient, createAuctionYodhaImportHandler } from './handler.mjs';

const { service } = createSupabaseDeps();
const env = name => globalThis.Deno.env.get(name);
globalThis.Deno.serve(createAuctionYodhaImportHandler({
  store: service ? createAuctionImportStore(service) : null,
  provider: createAuctionYodhaClient({
    url: env('AUCTION_YODHA_URL'), secret: env('AUCTION_YODHA_IMPORT_SECRET'),
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) }),
  }),
  log: (event, fields) => console.warn(event, JSON.stringify(fields)),
}));
