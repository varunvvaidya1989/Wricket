import { createRuntimeDeps, createSignerDeps } from '../_shared/streaming/runtime.mjs';
import { createStreamPlaybackHandler } from './handler.mjs';

globalThis.Deno.serve(createStreamPlaybackHandler({ ...createRuntimeDeps(), signer: createSignerDeps() }));
