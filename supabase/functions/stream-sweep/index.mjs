import { createRuntimeDeps } from '../_shared/streaming/runtime.mjs';
import { createStreamSweepHandler } from './handler.mjs';

const { store, cloudflare, log } = createRuntimeDeps();
globalThis.Deno.serve(createStreamSweepHandler({
  store, cloudflare, log, sweepSecret: globalThis.Deno.env.get('STREAM_SWEEP_SECRET') || null,
}));
