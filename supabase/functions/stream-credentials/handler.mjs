import { CREDENTIALS_TTL_SECONDS } from '../_shared/streaming/constants.mjs';
import { budgetExceeded, exceedsMaxDuration, fail, isActiveStatus, isPastGrace, json, toUsage } from '../_shared/streaming/http.mjs';
import { createUserFunction, loadAuthorisedStream } from '../_shared/streaming/userFunction.mjs';

/**
 * stream-credentials: RTMPS ingest URL and key for the streaming phone.
 * Fetched from Cloudflare on every call and never stored or logged.
 * Refused once the paying account is past its allowance plus the grace.
 */
export function createStreamCredentialsHandler(deps) {
  return createUserFunction('stream-credentials', deps, async ({ body, token, now }) => {
    const { stream, response } = await loadAuthorisedStream(deps, body, token);
    if (response) return response;
    if (!isActiveStatus(stream.status)) return fail('ALREADY_ENDED', 'This stream has ended. Start a new one.');
    if (exceedsMaxDuration(stream, now)) return fail('ALREADY_ENDED', 'This stream reached the maximum length.');
    if (stream.billing_owner_id) {
      const usage = toUsage(await deps.store.getUsage(stream.billing_owner_id));
      if (isPastGrace(usage)) return budgetExceeded(usage);
    }
    if (!stream.provider_input_id) {
      return fail('PROVIDER_UNAVAILABLE', 'The stream is still being prepared. Please try again.');
    }
    const ingest = await deps.cloudflare.getIngest(stream.provider_input_id);
    return json(200, {
      rtmpsUrl: ingest.rtmpsUrl,
      streamKey: ingest.streamKey,
      expiresAt: new Date(now.getTime() + CREDENTIALS_TTL_SECONDS * 1000).toISOString(),
    });
  });
}
