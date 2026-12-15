import { describe, expect, it } from 'vitest';

import { buildStreamReport, canReportStream, STREAM_REPORT_DETAILS_MAX, STREAM_REPORT_REASONS, streamReportReasonsFor } from './streamReport';

describe('stream report', () => {
  it('offers every contract reason once', () => {
    expect(STREAM_REPORT_REASONS.map(item => item.reason)).toEqual(['INAPPROPRIATE', 'NOT_CRICKET', 'PRIVACY', 'COPYRIGHT', 'OTHER']);
  });

  it('offers "Not this match" instead of "Not cricket" for racquet streams', () => {
    expect(streamReportReasonsFor('CRICKET')).toBe(STREAM_REPORT_REASONS);
    const badminton = streamReportReasonsFor('BADMINTON');
    expect(badminton.map(item => item.reason)).toEqual(['INAPPROPRIATE', 'NOT_THIS_MATCH', 'PRIVACY', 'COPYRIGHT', 'OTHER']);
    expect(badminton[1].label).toBe('Not this match');
    expect(buildStreamReport('s1', 'NOT_THIS_MATCH', '')).toEqual({ ok: true, input: { streamId: 's1', reason: 'NOT_THIS_MATCH' } });
  });

  it('needs a reason, and details for "something else"', () => {
    expect(buildStreamReport('s1', undefined, '')).toEqual({ ok: false, error: 'Choose a reason.' });
    expect(buildStreamReport('s1', 'OTHER', '   ')).toEqual({ ok: false, error: 'Tell us what is wrong.' });
    expect(buildStreamReport('s1', 'OTHER', 'Audio has slurs')).toEqual({ ok: true, input: { streamId: 's1', reason: 'OTHER', details: 'Audio has slurs' } });
  });

  it('trims details, omits empty ones and caps the length', () => {
    expect(buildStreamReport('s1', 'PRIVACY', '  ')).toEqual({ ok: true, input: { streamId: 's1', reason: 'PRIVACY' } });
    expect(buildStreamReport('s1', 'PRIVACY', '  kids on camera ')).toEqual({ ok: true, input: { streamId: 's1', reason: 'PRIVACY', details: 'kids on camera' } });
    const long = buildStreamReport('s1', 'COPYRIGHT', 'x'.repeat(800));
    expect(long.ok && long.input.details?.length).toBe(STREAM_REPORT_DETAILS_MAX);
  });

  it('is only offered to signed-in viewers with live video on', () => {
    expect(canReportStream({ liveVideoEnabled: true, signedIn: true })).toBe(true);
    expect(canReportStream({ liveVideoEnabled: true, signedIn: false })).toBe(false);
    expect(canReportStream({ liveVideoEnabled: false, signedIn: true })).toBe(false);
  });
});
