# Live video release checklist

Everything here must be done before live video is switched on for the public (`EXPO_PUBLIC_ENABLE_LIVE_VIDEO=true` in a store build). Owner: product, with the lead.

## Deployment order

**Badminton v1 (2026-12-15):** apply `20261216090000_streaming_racquet_sports.sql` first, then redeploy all seven `stream-*` functions (they now read `sport_scoring_match_id`), then ship flag-on builds. See [badminton requirements](badminton-streaming-requirements.md#release-order-review-finding).

**Done 2026-12-15:** migration `20261216090000` applied to production (`lzgnuqwvsioinwwrsdvn`), then all seven functions redeployed (stream-create v6, credentials v5, end v5, playback v3, webhook v6, sweep v5, admin-end v3). Smoke checks: unauthenticated stream-create returns 401 UNAUTHENTICATED; a guest `match_streams` read selecting `sport_scoring_match_id` returns 200. Android streaming-profile build `5fbd89bb` started from `d8427a5`. Production app builds keep live video off.

- Apply the stage 1 migration before deploying the updated functions or shipping a build with live video enabled. Both read fields introduced by the migration. Follow [backend setup](backend-setup.md) for secrets, sweep scheduling, and Realtime settings.
- Verify signed live playback and replay on staging. Decide whether to restrict or remove older non-public recordings with unsigned URLs before rollout.
- Verify private feed delivery while the public channels used by the original scoring path remain enabled.

## YouTube streaming (when released)

Secrets: `YOUTUBE_ENABLED` ('true' turns YouTube delivery on), `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REDIRECT_URI`, `YOUTUBE_TOKEN_KEY`, `YOUTUBE_FALLBACK_REFRESH_TOKEN`, `YOUTUBE_FALLBACK_ENABLED`, optional `YOUTUBE_WEB_RETURN_URL`. Order: migration `20261217090000`, then all stream functions plus `youtube-connect` and `youtube-oauth-callback`, then builds. Setup steps: [backend setup](backend-setup.md).

## Store declarations
- **Google Play**: declare CAMERA, RECORD_AUDIO and the foreground service type (camera/microphone) used while streaming in the Play Console; update the Data safety form (audio and video are captured and sent to a video provider, not stored on device); explain the foreground service with a short video if Play asks.
- **App Store**: camera and microphone purpose strings (in `app.config.ts`); background audio mode only if used; App Privacy answers for audio and video data; note that live content is user-generated and can be reported.
- iOS builds still link the streaming library with the flag off: confirm no ITMS purpose-string warnings, or exclude it for iOS until launch.

## Consent and minors
- The streamer confirms permission to stream everyone in the match (built).
- Policy: who may consent for under-18 players; default to tournament-only visibility for junior tournaments; organiser setting to forbid public streams.
- Terms of service and community guidelines updated for user-generated live video; a takedown contact.

## Moderation
- Report a stream (stage 1) and the admin kill switch (`stream-admin-end`) are live, and at least one platform admin is set in `app_private.platform_admins`.
- Someone owns the report queue (ops view) during match days; response target written down.
- Copyright: background music and broadcast re-streams can be taken down; repeat offenders lose streaming.

## Privacy and security
- Signed playback for tournament and followers streams (stage 1) verified on a real stream.
- Recording retention (30 days) confirmed by product and stated in the privacy policy.
- Ingest keys never logged; Cloudflare token scoped to Stream only and rotated on staff change.

## Cost and limits
- Monthly minutes allowance per paying account confirmed by product (default 600 minutes until plans exist).
- Cloudflare billing alerts set; weekly check of delivered and stored minutes.
- Paid plans or sponsorship decided before stage 2 volumes.

## Quality gate
- Pass the [device test plan](device-test-plan.md) on the pilot phones before enabling the flags publicly.
- `EXPO_PUBLIC_LIVE_BROADCAST` rolled out to a share of users first, with Realtime usage watched in the Supabase dashboard.
