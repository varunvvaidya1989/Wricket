# Live video review (streaming-reviewer)

Date: 2026-12-14. Scope: the whole uncommitted working tree (backend, viewer, publisher, lead integration). Reviewer wrote none of it.

## Gate

`npm run build:check` **passed**: lint clean, `tsc --noEmit` clean, Vitest **190 files / 1205 tests passed**, `check:env` and `check:architecture` passed, web export succeeded.

## Confirmed defects (most severe first)

### 1. Medium: an active stream is never ended if the phone does not call `stream-end`
- `supabase/functions/stream-webhook/handler.mjs:84-87`: `live_input.disconnected` moves LIVE to RECONNECTING. Nothing on the server ever moves RECONNECTING (or a CREATED row the phone left behind) to ENDED. There is no sweep or scheduled job, and `reconnectGraceSeconds` is enforced only on the phone.
- How it happens:
  - The app is killed, crashes or loses power while live.
  - The publisher reaches FAILED (`RECONNECT_EXPIRED`, a library error or `authError`), and the streamer leaves with the header back button (`components/streaming/publisher/GoLiveScreen.tsx:292`). FAILED is not "active", so `usePreventRemove` does not ask to end, and only the optional "End stream" button in the failure card calls `stream-end`.
  - `stream-end` fails at `GoLiveScreen.tsx:157`.
- Result:
  - The row stays RECONNECTING with no time limit.
  - Viewers see "Reconnecting… The video resumes automatically" with no end.
  - The Live tab badge (`lib/streaming/useMatchStream.ts:77`) shows "live video" for that match indefinitely.
  - The Cloudflare input stays enabled, so its key stays valid.
  - After 6 h, `stream-create` keeps returning this stale stream and `stream-credentials` refuses it with ALREADY_ENDED. The streamer has to find the "End stream" button before going live again.
  - The notice text at `GoLiveScreen.tsx:157` ("Viewers may see 'Reconnecting' for up to a minute") is wrong.
- Fix:
  - Add a server-side expiry, either `pg_cron` or a scheduled Edge Function. It should end rows that have been RECONNECTING for longer than about `reconnectGraceSeconds` plus a margin, and CREATED rows older than N minutes. It should disable the Cloudflare input first, then set ENDED. The same job can enforce the 6 h maximum for streams that stay connected (already listed as a known gap).
  - In the publisher, call `streamApi.end` (best effort) when leaving from FAILED with `stream.current` set, or when the FAILED reason is `RECONNECT_EXPIRED`.
  - Fix the notice text.

### 2. Low: `grant usage on schema app_private to anon` is unnecessary, and its documented reason is wrong
- Where: `supabase/migrations/20261214100000_match_streams.sql:113-115`, `docs/streaming/backend-setup.md:38`.
- Verified with PGlite (scratch script, same migration with line 115 removed, `app_private` USAGE revoked from PUBLIC and anon as in production): anon `select from public.match_streams` returned the guest-visible row, and a direct anon call of `app_private.can_view_match_stream` failed with "permission denied for schema app_private".
  - Postgres resolves policy expressions to function OIDs when the policy is created. At run time it checks only EXECUTE on the function, not schema USAGE.
  - The existing guest storage policy `guest_cricket_sponsor_logo` (20261120143400) already relies on this.
- What the grant exposes today (static analysis of all 137 migrations, with the default-privileges change in 20260726131507):
  - The `app_private` functions anon can EXECUTE are:
    - `add_tournament_owner()`: PUBLIC EXECUTE was never revoked because it predates the default-privileges change. It is a trigger function and cannot be called directly.
    - The five intentional guest functions: `get_guest_cricket_tournament`, `get_guest_cricket_tournament_workspace`, `get_guest_cricket_tournament_statistics`, `search_guest_cricket_tournaments`, `is_guest_cricket_sponsor_logo`.
    - The new `can_view_match_stream`.
  - Every other `app_private` function revokes PUBLIC/anon explicitly, or was created after the default-privileges revoke.
  - `app_private` is not in `[api] schemas` (`["public", "graphql_public"]`).
  - So nothing harmful is callable today. The grant only widens the surface for future mistakes, for example a function created by a role that the default privileges do not cover, or a string-bodied SECURITY INVOKER wrapper that anon can execute.
- Fix (narrowest):
  - Delete line 115 and correct the comment and `backend-setup.md:38`. Keep `grant execute on function app_private.can_view_match_stream(uuid, text) to anon, authenticated`.
  - In `lib/streaming/match-streams-migration.test.ts`, assert `has_schema_privilege('anon','app_private','USAGE') = false`, and keep the guest-read test. That test then proves the policy works without the grant.
  - Optionally, in a later migration, `revoke execute on function app_private.add_tournament_owner() from public` for hygiene.

## Release safety: verified

- **Android permissions with the flag off match HEAD.** I ran `npx expo config --type introspect` in clean sandboxes (no stale `android/` folder) for `HEAD:app.json` + `HEAD:app.config.ts` and for the working tree with the flag unset. Both give the same manifest permissions: CAMERA(remove), INTERNET, MODIFY_AUDIO_SETTINGS, READ/WRITE_EXTERNAL_STORAGE, RECORD_AUDIO(remove), SYSTEM_ALERT_WINDOW, VIBRATE. There is no new service, no PiP, and no new iOS usage strings. `expo-video` with default options adds nothing.
- **Autolinking.** `npx expo-modules-autolinking react-native-config --platform android --json`:
  - Flag off: `react-native-nitro-rtmp-publisher` is absent. `react-native-nitro-modules` is still linked; it has no manifest permissions.
  - Flag `true`: both are linked.
  - iOS: the publisher is linked in every build.
- **Flag-on builds declare a lot. Call this out for the store declarations.**
  - App manifest: RECORD_AUDIO, FOREGROUND_SERVICE, FOREGROUND_SERVICE_MEDIA_PLAYBACK, `ExpoVideoPlaybackService`, `supportsPictureInPicture` on MainActivity.
  - The library's AAR manifest adds CAMERA, RECORD_AUDIO, ACCESS_NETWORK_STATE, WAKE_LOCK, FOREGROUND_SERVICE, FOREGROUND_SERVICE_CAMERA, FOREGROUND_SERVICE_MICROPHONE, POST_NOTIFICATIONS and a camera/mic service.
  - iOS: NSCameraUsageDescription, NSMicrophoneUsageDescription and `UIBackgroundModes: [audio]`.
  - Play Console needs foreground-service declarations for mediaPlayback, camera and microphone. App Review needs a justification for background audio.
  - The mediaPlayback service, PiP and background audio come from the **viewer** options `withLiveVideo` sets on `expo-video` (`app.config.ts:24-25`). The publisher does not need them. Consider dropping them for the first release to shrink the declarations.
- **Startup crash risk.** Only `components/streaming/publisher/GoLiveScreen.tsx` imports `./Publisher`. Only `Publisher.tsx` imports `react-native-nitro-rtmp-publisher` and `react-native-nitro-modules`. `GoLiveScreen` is loaded only through `React.lazy` in `app/wricket/match/[id]/stream.tsx:15`, which renders it only when `isLiveVideoEnabled()`. No other import path exists.
- **Flag inlining.** `isLiveVideoEnabled` references `process.env.EXPO_PUBLIC_ENABLE_LIVE_VIDEO` literally. The web export bundle contains `isLiveVideoEnabled=function(t={EXPO_PUBLIC_ENABLE_LIVE_VIDEO:void 0})`, so the value is inlined.
- **Flag off at run time.** `useMatchStream` and `useLiveVideoMatchIds` make no query and open no channel. The Live tab renders exactly as before (empty set). The player and the Go live row are gated. The `/stream` route shows "not available".

## Edge function authentication: verified

- `stream-create`, `stream-credentials` and `stream-end` all go through `createUserFunction` (`supabase/functions/_shared/streaming/userFunction.mjs:13-39`).
  - A bearer token is required, then `auth.getUser(token)`. An invalid token gives 401.
  - Then the `can_stream_cricket_match` RPC runs under the caller's JWT.
  - All of this happens before any service-role read of match data, any write, or any Cloudflare call.
  - Credentials and end check `canStream` against the stream's own `match_id`.
  - `verify_jwt = false` is therefore safe.
- `stream-webhook`:
  - `Webhook-Signature`: HMAC-SHA256 over `time.rawBody`, compared in constant time, with ±300 s tolerance.
  - `cf-webhook-auth`: compared in constant time through SHA-256, and a `ts` older than 900 s is rejected.
  - Requests without either header get 401. Missing secrets give 503.
- Ingest keys are never stored, logged, or put in errors. The client sees only the contract columns; `provider_input_id` and `created_by` are column-revoked.

## Suggestions (not defects)

1. **Signed playback URLs before enabling the flag in production.** `backend-setup.md:113` documents this. TOURNAMENT and FOLLOWERS streams are hidden only by RLS: anyone with the HLS URL can watch. Given the default for minors, ship `requireSignedURLs` with short-lived tokens before release.
2. **Stale local `android/` folder.** It is gitignored but prebuilt with the flag off. Running introspect in the repo shows `RECORD_AUDIO tools:node="remove"` even with the flag on. A local `expo run:android` with the flag on needs `npx expo prebuild --clean`, or the microphone stays stripped. EAS builds prebuild clean, so they are not affected.
3. Add `EXPO_PUBLIC_ENABLE_LIVE_VIDEO=false` to `.env.example` and the PR notes (repository rule: highlight new environment variables).
4. Wrap the lazy `GoLiveScreen` in an error boundary. A flag-on JS bundle running on a binary without the native module (for example if OTA updates are enabled later; today `updates.enabled` is false) would otherwise show the router error screen.
5. **iOS builds with the flag off still link HaishinKit.** They have no camera or microphone usage strings. Check that App Store Connect does not raise ITMS-90683 on a TestFlight upload before the next iOS release.
6. `live_input.errored` sets FAILED (terminal) while the phone may keep publishing (documented). Consider RECONNECTING plus the expiry from defect 1.
7. `stream-create` silently ignores the requested `visibility` when an active stream already exists. Return it, or reject a mismatch, so the streamer is not misled about the audience.
8. `Publisher.applyProfile` while live calls `stopStream` and `startStream`. If the library emits `disconnect` for that, the app enters RECONNECTING and `observeDrop` may step quality down again. Check on a device.
9. Notifications `ts` is bounded in the past only, not in the future. This is minor, because the shared secret is the real authentication.

## Not verified

- Native publishing on a real Android or iOS device: permissions prompt, foreground service, reconnect, quality step-down, thermal events.
- Cloudflare behaviour: Notifications payload fields, `liveInput` in the recording webhook, the `enabled:false` effect.
- Supabase Realtime column filtering under column grants, and pg_graphql reflection of `app_private` for anon. Not testable without a hosted project. Removing the grant in defect 2 makes the second question moot.
- RLS on the hosted database. The migration was tested only in PGlite with stub tables. Column names and types match the real migrations (`match_follows.status`, `tournament_follows.status`, `team_account_members.status`, `tournaments.guest_viewing`).
