import type { StreamReportInput, StreamReportReason, StreamSport } from '@/lib/streaming/contract';

/** Viewer-facing choices for reporting a stream, in display order. */
export const STREAM_REPORT_REASONS: readonly { reason: StreamReportReason; label: string; detail: string }[] = [
  { reason: 'INAPPROPRIATE', label: 'Inappropriate content', detail: 'Violence, nudity, hate or harassment' },
  { reason: 'NOT_CRICKET', label: 'Not cricket', detail: 'The video is not this match' },
  { reason: 'PRIVACY', label: 'Privacy', detail: 'Shows someone who did not agree to be filmed' },
  { reason: 'COPYRIGHT', label: 'Copyright', detail: 'Uses video or music the streamer does not own' },
  { reason: 'OTHER', label: 'Something else', detail: 'Tell us what is wrong below' },
];

/**
 * Reasons offered for a stream of this sport. Racquet-sport streams say "Not
 * this match" (NOT_THIS_MATCH) instead of "Not cricket"; cricket is unchanged.
 */
export function streamReportReasonsFor(sport: StreamSport): typeof STREAM_REPORT_REASONS {
  if (sport === 'CRICKET') return STREAM_REPORT_REASONS;
  return STREAM_REPORT_REASONS.map(item => item.reason === 'NOT_CRICKET'
    ? { reason: 'NOT_THIS_MATCH' as const, label: 'Not this match', detail: 'The video shows a different match or no match' }
    : item);
}

/** stream_reports.details is cut to this length by streamApi.report. */
export const STREAM_REPORT_DETAILS_MAX = 500;

/** Builds the report to send, or explains what is missing. */
export function buildStreamReport(streamId: string, reason: StreamReportReason | undefined, details: string):
  { ok: true; input: StreamReportInput } | { ok: false; error: string } {
  if (!reason) return { ok: false, error: 'Choose a reason.' };
  const trimmed = details.trim().slice(0, STREAM_REPORT_DETAILS_MAX);
  if (reason === 'OTHER' && !trimmed) return { ok: false, error: 'Tell us what is wrong.' };
  return { ok: true, input: trimmed ? { streamId, reason, details: trimmed } : { streamId, reason } };
}

/** The Report action shows for signed-in viewers when live video is on. */
export function canReportStream(input: { liveVideoEnabled: boolean; signedIn: boolean }): boolean {
  return input.liveVideoEnabled && input.signedIn;
}
