import type { EdgeHandler, StreamRow, SweepDeps } from '../_shared/streaming/types.d.mts';

export function createStreamSweepHandler(deps: SweepDeps): EdgeHandler;
export function isExpired(stream: StreamRow, at: Date): boolean;
