import { createRuntimeDeps } from '../_shared/streaming/runtime.mjs';
import { createStreamCreateHandler } from './handler.mjs';

globalThis.Deno.serve(createStreamCreateHandler(createRuntimeDeps()));
