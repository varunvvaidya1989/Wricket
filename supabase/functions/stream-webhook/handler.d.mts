import type { EdgeHandler, WebhookDeps } from '../_shared/streaming/types.d.mts';

export function createStreamWebhookHandler(deps: WebhookDeps): EdgeHandler;
