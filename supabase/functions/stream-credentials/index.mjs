import { createRuntimeDeps } from '../_shared/streaming/runtime.mjs';
import { createStreamCredentialsHandler } from './handler.mjs';

globalThis.Deno.serve(createStreamCredentialsHandler(createRuntimeDeps()));
