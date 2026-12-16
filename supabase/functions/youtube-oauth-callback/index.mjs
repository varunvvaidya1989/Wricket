import { createYouTubeRuntimeDeps } from '../_shared/streaming/runtime.mjs';
import { createYouTubeOAuthCallbackHandler } from './handler.mjs';

globalThis.Deno.serve(createYouTubeOAuthCallbackHandler(createYouTubeRuntimeDeps()));
