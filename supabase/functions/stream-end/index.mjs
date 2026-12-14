import { createRuntimeDeps } from '../_shared/streaming/runtime.mjs';
import { createStreamEndHandler } from './handler.mjs';

globalThis.Deno.serve(createStreamEndHandler(createRuntimeDeps()));
