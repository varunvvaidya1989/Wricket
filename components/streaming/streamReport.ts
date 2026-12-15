import type { StreamReportInput, StreamReportReason } from '@/lib/streaming/contract';

/** Viewer-facing choices for reporting a stream, in display order. */
export const STREAM_REPORT_REASONS: readonly { reason: StreamReportReason; label: string; detail: string }[] = [
  { reason: 'INAPPROPRIATE', label: 'Inappropriate content', detail: 'Violence, nudity, hate or harassment' },
  { reason: 'NOT_CRICKET', label: 'Not cricket', detail: 'The video is not this match' },
  { reason: 'PRIVACY', label: 'Privacy', detail: 'Shows someone who did not agree to be filmed' },
  { reason: 'COPYRIGHT', label: 'Copyright', detail: 'Uses video or music the streamer does not own' },
  { reason: 'OTHER', label: 'Something else', detail: 'Tell us what is wrong below' },
];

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
