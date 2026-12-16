import { createYouTubeRuntimeDeps } from '../_shared/streaming/runtime.mjs';
import { createYouTubeConnectHandler } from './handler.mjs';

globalThis.Deno.serve(createYouTubeConnectHandler(createYouTubeRuntimeDeps()));
