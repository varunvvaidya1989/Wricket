import { createRuntimeDeps } from '../_shared/streaming/runtime.mjs';
import { createStreamAdminEndHandler } from './handler.mjs';

globalThis.Deno.serve(createStreamAdminEndHandler(createRuntimeDeps()));
