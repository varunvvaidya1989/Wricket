import { createRuntimeDeps, readWebhookSecrets } from '../_shared/streaming/runtime.mjs';
import { createStreamWebhookHandler } from './handler.mjs';

const { store, cloudflare, log } = createRuntimeDeps();
globalThis.Deno.serve(createStreamWebhookHandler({ store, cloudflare, log, ...readWebhookSecrets() }));
