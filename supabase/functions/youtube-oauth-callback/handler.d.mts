import type { EdgeHandler } from '../_shared/streaming/types.d.mts';

export function createYouTubeOAuthCallbackHandler(deps: Record<string, unknown>): EdgeHandler;
export function returnUrl(config: { webReturnUrl: string }, returnTo: string, status: string, nonce?: string): string;
