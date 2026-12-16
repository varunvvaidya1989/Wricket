# Review: live video and live score scaling, stage 1

## Follow-up on 2026-12-14

The stage 1 migration now lets the service role derive billing ownership. The moderation index prevents restarts after a takedown until support clears the block, including when a create request races the takedown. The client replaces closed channels and resyncs on rejoin. Healthy first joins load once, the Live tab retains channels for cards that stay visible, and deleting a match skips broadcasts for its removed events.

The integration test uses actual scoring RPCs and database trigger payloads with a simulated Realtime transport. One normal ball reached 100 guest feed instances without another database read. Dropping the previous ball from delivery triggered one catch-up read per viewer. The full `npm run build:check` passed with 1,374 tests across 200 files and a successful Expo web export. The [device pilot](device-test-plan.md) and hosted checks in the [release checklist](release-checklist.md) remain pending.

## Original review

Reviewer: streaming-reviewer. Date: 2026-12-14.
Scope: the uncommitted working tree (every modified and untracked file in `git status`), checked against `docs/streaming/scaling-plan.md`, `lib/streaming/contract.ts` and `lib/live/matchFeedContract.ts`. The tester's concurrent files under `lib/streaming/scale/**` and `scripts/streaming/**` are not reviewed.

## Gate

`npm run build:check` exits 0: lint clean, `tsc --noEmit` clean, **Vitest 199 test files / 1367 tests passed**, check:env and check:architecture passed, web export succeeded. The count may include tester files added while the run was in progress.

`20261214100000_match_streams.sql` is unchanged (it does not appear in `git status`).

## Verdict

**Do not ship yet.** Finding 1 stops every new stream as soon as the migration is applied. Fix it, and add a test that inserts the row as `service_role`, before the migration goes to production. Fixes for findings 2 and 3 are strongly recommended. The rest are low-severity items, or things to check on the real Realtime and Cloudflare services.

---

## 1. CRITICAL: after the migration, `stream-create` cannot insert a stream

`supabase/migrations/20261215090000_streaming_scale_stage1.sql:46-62`

`app_private.prepare_match_stream()` is a **security invoker** trigger function. On INSERT it calls `app_private.stream_billing_owner()`. Line 33 revokes EXECUTE on that function from `public, anon, authenticated` and never grants it to `service_role`. The Edge Functions insert into `match_streams` with the service-role client (`store.mjs insertStream`), so the trigger runs as `service_role`. That role has USAGE on `app_private` (from `20261011042612`) but no EXECUTE on the function. The repo already grants EXECUTE to `service_role` explicitly for this reason, as the MVP worker migration does.

- **What fails:** once the migration is applied, every `stream-create` that needs a new row gets `permission denied for function stream_billing_owner`. `insertStream` turns that into `StoreError('insert')`, and the streamer sees "Live video is temporarily unavailable". No stream can start. Already deployed (pre-stage-1) functions break the same way.
- **Verified:** I reproduced it on PGlite with the same grants: `SET ROLE service_role; INSERT ...` gives `permission denied for function stream_billing_owner`. The migration test misses it because its insert (`streaming-scale-migration.test.ts:207-210`) runs as the superuser.
- **Fix:** make `prepare_match_stream()` `security definer` (keep `set search_path = ''`; it is already revoked from clients and only reached as a trigger). Alternatively, `grant execute on function app_private.stream_billing_owner(uuid) to service_role`. Add a test that inserts and updates `match_streams` as `service_role` and checks that `billing_owner_id` is derived.

## 2. MEDIUM: a stream ended by an admin can be restarted at once

`supabase/functions/stream-admin-end/handler.mjs`, `supabase/functions/stream-create/handler.mjs:34-48`

`stream-admin-end` marks the stream ENDED with reason ADMIN. Nothing then stops the same scorer from tapping Go Live again. `stream-create` only checks for an active stream, the hourly create count (10) and minutes. The publisher shows "STOPPED BY SPORTSTAGE", but "Try again" or a new session creates a fresh stream within seconds.

- **What fails:** a moderator takes down abusive or copyright content, and it is back on air a minute later, up to 10 times an hour.
- **Fix:** in `stream-create`, refuse with FORBIDDEN (or a new contract code) while the match has an ADMIN-ended stream that has not been cleared, or put the creator or match on a server-side block list (for example `app_private.stream_blocks`) that admins manage. Add a test.

## 3. MEDIUM: a shared topic channel that reaches CLOSED is never recovered

`lib/live/matchFeed.ts:347-399`

`openTopic` records `status = 'CLOSED'` and tells listeners. But `createMatchFeed` (`:545-554`) and `followMatchCards` ignore CLOSED, and the entry stays in `topics` with its dead channel. realtime-js rejoins automatically after CHANNEL_ERROR and TIMED_OUT, but not after a server-initiated close (for example authorisation lost when the token is refreshed, or the server closing the channel). Later `followTopic` calls for the same topic attach to the dead entry and get no status callback at all, because only `SUBSCRIBED` is replayed to late listeners.

- **What fails:** the match page and score bug quietly stop updating, with no "Updates interrupted" banner. Only foreground or pull-to-refresh fixes it.
- **Fix:** when CLOSED arrives and `entry.closed` is false, drop the entry from `topics` (or reopen after a backoff), and report it to feeds as disconnected (`setConnected(false)`). Give late listeners the current CHANNEL_ERROR or CLOSED status too, not only SUBSCRIBED. Add tests.

## 4. LOW/MEDIUM: Realtime authorisation is checked only at join

`supabase/migrations/20261215090000_streaming_scale_stage1.sql:280-293, 416-441`

Access to `match-feed:<id>` is decided when the channel joins (and when the token is refreshed). A guest joins with the anon key, which never refreshes. If a match changes from PUBLIC to non-PUBLIC during play, guests who already joined keep receiving events and snapshots until they rejoin.

- The audience otherwise matches today's table reads. Guests get PUBLIC matches through `matches_read_public_member_or_follower`. Every signed-in user gets every match through `matches_read_all_users`, as for `match_events` and `match_snapshots` today. It is wider than the `match_streams` audience, which also applies tournament `guest_viewing`. That is not a new leak, but the plan's wording "authorised by the match's existing read rules" should state it.
- **Fix (if visibility changes mid-match matter):** document the limitation, or have clients leave and rejoin the channel when a `match` message arrives, so they are re-checked. Clients that are no longer authorised then get CHANNEL_ERROR. The server cannot evict them.

## 5. LOW (needs checking on the real service): public channels on the same topic name

The triggers send with `private = true` and clients join with `private: true`. A restrictive INSERT policy stops clients sending on private feed topics. Separately, a client could join a **public** channel named `match-feed:<id>` and broadcast forged `snapshot` messages to the public channel of that name. Whether those reach private subscribers depends on how Realtime separates public and private namespaces, which I could not verify.

- **Fix:** turn off "Allow public access" (private channels only) in the project's Realtime settings, if nothing else uses public broadcast channels, and add it to `docs/streaming/release-checklist.md`. `parseMatchFeedMessage` validates the shape but cannot validate the values.

## 6. LOW: deleting a match or tournament sends one broadcast per event

`supabase/migrations/20261215090000_streaming_scale_stage1.sql:319-337, 399-400`

The AFTER DELETE row trigger on `match_events` also fires for FK cascades from `matches`. Deleting a match with 600 balls, or a whole tournament, makes hundreds or thousands of `realtime.send` inserts inside the delete transaction. Scoring itself is safe: every send is wrapped and never raises. Per ball, the cost is two or three small `realtime.messages` inserts plus one row comparison (including `scorecard` jsonb), which is fine.

- **Fix:** skip the broadcast when it is a cascade (`if pg_trigger_depth() > 1 then return null;` inside `broadcast_match_event`), or use a statement-level trigger with transition tables.

## 7. LOW: every feed open reads the whole match twice

`lib/live/matchFeed.ts:543-558`

`createMatchFeed` calls `runLoad()` straight away, and again on the first `SUBSCRIBED` (if a load is still running, `loadAgain` queues a second one). Each viewer opening a match therefore does two full `liveMatchApi.get` reads (match, all events, players, squads). The plan aims for one.

- **Fix:** on the first SUBSCRIBED, skip the reload when a load started after `followTopic` was called and is still in flight or has finished. Keep the reload for rejoins (`first === false`). Messages received during that load are already replayed.

## 8. LOW: Live tab channels churn whenever the list changes

`app/wricket/(tabs)/live.tsx:103-105`, `lib/live/matchFeed.ts:590-622`

The effect depends on `loadedMatchIdsKey`. Any change (paging, `reloadLiveList` after a status change, reordering) stops every topic first, which drops ref counts to 0 and removes the channels, and then follows them again. All 20 channels leave and rejoin, each with an RLS check, and messages in between are lost. Snapshots carry absolute totals, so the next ball corrects the cards.

- **Fix:** follow the new set before stopping the old one, or diff the sets, so unchanged topics keep their channel.

## 9. LOW: older non-public streams stay unsigned

`requireSignedURLs` is set only when inputs are created or updated by the new code. Non-public live inputs and recordings created before stage 1 keep plain URLs. Their `playback_url` and `replay_url` remain readable by the stream audience under RLS, and the plain URL plays for anyone who has it. The app now asks `stream-playback` for a signed URL for every non-public stream, so the app itself is fine.

- **Fix:** run a one-off backfill (PUT `requireSignedURLs: true` on active non-public inputs, and on recordings still kept), or accept this and note it in the release checklist.

For new streams: tokens are issued only after `canViewStream` with the caller's JWT (an RLS read of `match_streams.id`), and unknown or forbidden streams return NOT_FOUND. Claims are `{sub, kid, exp}` with an RS256 `kid` header. Lifetime is 240 minutes, under the 24-hour cap. The client refreshes 60 seconds before expiry and once after a player error. The signing JWK is server-only (`CLOUDFLARE_STREAM_SIGNING_*`, not `EXPO_PUBLIC_*`) and is never logged. The client never plays a stored URL for a non-public stream (`StreamPlayer` uses `withSignedSource`). PUBLIC streams keep plain URLs by design.

## 10. LOW: spend-control edge cases

- **Rate limit race** (`stream-create/handler.mjs:39-48`): count-then-insert is not atomic. Parallel creates for *different* matches can each pass at 9 of 10. The one-active-stream index caps it at one per match. Reusing an active stream does not count, which is correct. Acceptable; to make it exact, do the count and insert in one SQL function with an advisory lock per user.
- **Budget** is checked only at create (`remainingMinutes <= 0`). Parallel streams on one account can each start with 1 minute left. They are then ended by the sweep at allowance + 5 minutes, and `stream-credentials` refuses past the grace. Consistent with the plan.
- **Billing owner cannot be spoofed:** the trigger always sets it on INSERT (once finding 1 is fixed), clients cannot write `match_streams`, and the test covers an attempt to supply it. If both the tournament creator and the match creator are deleted, the owner is NULL. `stream-create` then fails with a 500 ("temporarily unavailable"), and a pre-existing stream with a NULL owner is never budget-checked. This is rare; consider a clear error code.
- **Usage maths** checked: UTC calendar month, clipped at both ends, running streams counted up to now, ENDED and FAILED rows always have `ended_at` (existing constraint). `ceil(used) > allowance + 5` in JS is equivalent to the SQL's unrounded `used > allowance + 5`.
- **Sweep ALLOWANCE path:** `endStream` disables the Cloudflare input before marking the row ENDED. If Cloudflare fails, the row stays active and is retried. The fresh row and fresh usage are re-checked before ending. Verified in `lifecycle.mjs:11-22` and `stream-sweep/handler.mjs:86-106`.

## 11. LOW: with broadcast on, list screens miss status changes of non-public matches

`live-matches` carries only PUBLIC matches (correct for privacy). With `EXPO_PUBLIC_LIVE_BROADCAST=true`, the Live tab and tournament live pages no longer notice a non-PUBLIC match (visible to signed-in users) starting or finishing until focus or pull-to-refresh. Matches already shown still refresh through their own topic's `match` message. Separately, the tournament live page reloads on every PUBLIC status change across the platform (debounced), which is still far less than today.

- **Fix:** accept and document, or add a slow poll (for example 60 seconds) on those screens when broadcast is on.

## 12. LOW: release order

Apply the migration **before** deploying the functions and shipping an app build with live video on:
- `STREAM_ROW_COLUMNS` selects `billing_owner_id`, `end_reason` and the other new columns, so functions deployed first fail every read.
- `MATCH_STREAM_COLUMNS` selects `end_reason` (granted to clients only by this migration), so viewers on a new build get 42703 or 42501 before it.

Add this to `release-checklist.md` if it is not there.

## 13. INFO: publisher

- The server-end follower (`GoLiveScreen.tsx:217-254`) clears its interval, Realtime subscription and `active` flag on cleanup. `inFlight` stops overlapping polls. SERVER_ENDED goes through ENDING, where `publisher.stop()` runs and `endOnServer` short-circuits because `serverClosed = true`, then STOPPED and ENDED. No stream-end is sent for a stream the server ended. If the user ends the stream at the same time, the reducer ignores SERVER_ENDED once `stopRequested` is set, and `stream-end` is idempotent (200 on an ENDED row). I found no error-producing race.
- Edge case: `getForMatch` reads the newest row for the match. If another device starts a new stream right after ours is ended, `isServerEnded` sees a different id and never fires. The phone then falls back to reconnect expiry. Low; reading by stream id would be exact.

## 14. Checked and found correct

- **Realtime policies:**
  - Topic parsing is anchored (`^match-feed:<uuid>$`; `substr(…, 12)` is right for the 11-character prefix).
  - Malformed, unknown or prefix-trick topics are refused by both the permissive and the restrictive guard. Presence is refused (`extension = 'broadcast'`).
  - The restrictive INSERT guard blocks client sends on every feed topic and on `live-matches`.
  - `live-matches` receives only `{matchId, status, updatedAt}` of PUBLIC matches.
  - The policy helpers are bound by OID, so anon needs EXECUTE only, the same pattern as `match_streams_read_audience`. The test covers it.
  - `can_receive_match_feed` is `security invoker` with `SET`, so it is not inlined and is evaluated under the caller's `matches` RLS.
- **Triggers:**
  - Every `realtime.send` is wrapped twice in exception handlers.
  - The only unguarded expression, `old is not distinct from new` on `match_snapshots`, compares uuid, bigint, jsonb and timestamptz, which cannot raise.
  - All SECURITY DEFINER functions set `search_path = ''` and are revoked from clients.
  - The triggers are created only when `realtime.send` exists.
- **Reports:**
  - Clients can only INSERT `(stream_id, reason, details)`. `reporter_id` defaults to `auth.uid()` and the policy checks it.
  - Reporting requires that the reporter can view the stream.
  - The minimal SELECT on `(stream_id, reporter_id)` of one's **own** rows exposes only which streams the caller has reported. It shows no reason or details and nothing about other people. That is acceptable.
  - Clients get no UPDATE or DELETE.
- **Admin:**
  - `app_private.platform_admins` and the `stream_ops` view are service-role only, and `app_private` is not exposed through PostgREST.
  - `is_stream_platform_admin()` only tells the caller about themselves and is checked with the caller's JWT.
  - The admin reason is limited to 500 characters and stored server-side only (`end_note`).
- **Flag off (`EXPO_PUBLIC_LIVE_BROADCAST` unset):** behaviour is unchanged on every path I diffed:
  - `liveMatchApi.subscribe` and `subscribeList` return before any new code, and `subscribeLoaded` is untouched.
  - The match page's `receive` refactor behaves the same as before: `progress()` is `score.latestSequence`, and the initial load, AppState listener, 15-second recovery poll and subscription are all kept.
  - The Live tab keeps `subscribeLoaded` and adds no list subscription.
  - The tournament live page's new effect returns early.
  - The team page is untouched and goes through the unchanged `subscribe`.
  - `useLiveScoreSnapshot` keeps its old path.
  - Importing `matchFeed.ts` has no side effects at module load.
- **Flag off (`EXPO_PUBLIC_ENABLE_LIVE_VIDEO` unset):** `StreamPlayer` renders only when `isLiveVideoEnabled()`. Signed playback and the report sheet live inside it, and the Report button is gated as well. `useMatchStream` is gated. No streaming calls are made.
- **Client feed:**
  - Resync happens on sequence gaps, structural events, unknown players, innings changes, `match` messages, malformed messages, rejoins, foreground and snapshots ahead of events (1.5-second grace).
  - Messages received during a load are replayed on top of it.
  - Ref counting removes the channel only when the last listener leaves. Re-joins wait for a pending removal.
  - StrictMode double mount is safe: the first entry is marked closed before its async open creates a channel.
  - All timers are cleared on `close()`.
  - `setAuth()` runs before every private join. Later sign-in, sign-out and token refreshes rely on supabase-js pushing the new token to joined channels (supabase-js 2.109). I did not verify that on a device.

## Not verified

- **Real Supabase Realtime:** the probe sequence for private channels, OID-bound policy helpers for anon on the hosted server, separation of public and private namespaces (finding 5), behaviour after CLOSED and rejoin (finding 3), the token push after sign-in or sign-out, and delivery order and latency at load. The PGlite test uses a stub `realtime` schema.
- **Real Cloudflare Stream:** whether `recording.requireSignedURLs` on a live input enforces signed tokens on live HLS by input id, that the self-signed RS256 tokens are accepted, and the behaviour of the base64 `jwk` from `POST /stream/keys`.
- **Devices:** publisher server-end handling, signed URL refresh while playing (the player remounts when the URL changes, about every 4 hours), and expo-video with tokenised URLs.
- **Realtime `postgres_changes` on `match_streams`:** whether it filters the new server-only columns (`end_note`, `ended_by`, `billing_owner_id`, `last_error_*`) by column privilege. The earlier migration relies on the same behaviour for `provider_input_id` and `created_by`.

---

## Badminton v1 review, 2026-12-15

Reviewer: streaming-reviewer. Scope: the uncommitted working tree that extends live video to badminton (migration `20261216090000_streaming_racquet_sports.sql`, `stream-*` / `_shared/streaming` changes, guest watch page, access gate, returnTo, viewer/publisher changes), checked against `docs/streaming/badminton-streaming-requirements.md`.

**Gate:** `npm run build:check` passed (exit 0): lint clean, `tsc --noEmit` clean, Vitest **208 files / 1502 tests passed**, check:env and check:architecture passed, web export done (includes `/badminton/match/[id]/watch` and `/stream`).

**No Critical or High findings.**

### Medium

1. **Spoiler guard is off while a signed (TOURNAMENT) stream is still connecting, so the score can go backwards.** CONFIRMED by reading.
   `components/streaming/StreamPlayer.tsx:118` reports `live: view.showScoreBug`. `withSignedSource` (`components/streaming/signedPlayback.ts:100`) sets `showScoreBug: false` while the signed URL is being fetched ("Connecting to the video…"), and the `unavailable` states do the same. `SportCloudMatchFeedScreen.tsx:79` then computes `guarding = false`, so the live score panel and rally list are shown. Once the signed URL is ready, `live` turns true, `guarding` turns true, and the screen switches to `guardedPanels`. Those panels are empty ("Syncing the score with the video…", line 117) and later show the *delayed* score. The viewer therefore sees the live score first and then an older one. TOURNAMENT is the default audience for friendlies and private competitions, so most badminton streams hit this.
   Fix: report `live` from the stream (status LIVE/RECONNECTING and a video source expected), not from `showScoreBug`. Or keep `guarding` true while the player is in the signed "connecting" state, and turn it off only for `ended`/`replay`/`unavailable`.

2. **Deploy order: every stream function and every flag-on app build now reads `sport_scoring_match_id`.** CONFIRMED by reading.
   `supabase/functions/_shared/streaming/constants.mjs:61` (`STREAM_ROW_COLUMNS`) is shared by create, credentials, end, webhook, sweep, playback and admin-end. `lib/streaming/streamApi.ts:45` (`MATCH_STREAM_COLUMNS`) is used by every viewer. If any function, or a streaming-profile app build, ships before the migration, every `match_streams` query fails with "column does not exist", **including cricket** (webhook updates, sweep, playback, Watch).
   The other way round is safe: with the migration applied, the old functions still work for cricket. If only create/credentials/end are redeployed (as R5 lists), the old sweep/admin-end/webhook still handle racquet rows. Their old `inputIds` then sends `matchId: null`, so the Cloudflare meta becomes `sportstage-match-null` (cosmetic), and the old admin-end response has `matchId: null`.
   Fix: in the release checklist and `docs/streaming/backend-setup.md` (neither mentions this migration yet), state "apply `20261216090000` first, then deploy **all seven** `stream-*` functions, then ship any flag-on build".

### Low

3. **The watch route is open even with the flag off, and it skips the sport-access check.** CONFIRMED.
   `components/providers/RootAccessGate.tsx:73` lets `isSportMatchWatch` bypass `isSportReleased` and connected-sport access, and line 42 makes it a public route. With `EXPO_PUBLIC_ENABLE_LIVE_VIDEO` unset, `/badminton/match/<id>/watch` now renders a "No live video" page by deep link (before this change it was an unmatched route). Nothing links to it with the flag off, and no data is exposed: no query runs and the page shows "No live video". Strictly, though, flag-off is not identical to before.
   The predicate matches only `<sport>/match/[id]/watch`, and only badminton has that file: other sports resolve to not-found. No other route is opened.
   Fix: add `isLiveVideoEnabled()` to `isSportMatchWatch`, or `router.replace('/live')` in `watch.tsx` when `!enabled`.

4. **"Go live" is shown to signed-in non-scorers.** CONFIRMED.
   `SportCloudLiveScoreScreen.tsx:244` hides "Go live" in `mode=view` but not when `canScore` is false. A viewer who opened `/score` without permission gets the full Go live flow and only fails at stream-create (FORBIDDEN). No security impact: the server checks `can_stream_sport_match`.
   Fix: add `&& canScore`.

5. **Smooth 60 "Wi-Fi only" relies on the streamer saying so before going live.** CONFIRMED (by design).
   `GoLiveScreen.tsx:424-440` offers SMOOTH_60 whenever the network is not known to be cellular. It asks for confirmation ("On Wi-Fi, use it"), and only the publisher's `network-changed(cellular)` event (once live) steps it down. A streamer on mobile data who taps confirm goes live at 4 Mbps until the library reports a change, which may never happen if the phone started on cellular.
   The rest is as required: never auto-selected (`PROFILE_ORDER`, and the `PROFILE_CHANGED` reducer refuses SMOOTH_60), it drops to STANDARD on step-down, steps down when WARM, is hidden on iOS (`selectableProfiles`), and is not offered for cricket.
   Fix (later): check `@react-native-community/netinfo` (or equivalent) before going live.

6. **Default audience for PUBLIC competitions is PUBLIC.** CONFIRMED.
   `publisherLogic.ts:103` defaults a PUBLIC competition match to PUBLIC. This follows R4 (a product decision), but the earlier plan and the reviewer checklist assume a non-public default for tournament matches because of consent and minors. The consent checkbox is still required.
   Fix: none if the product owner confirms. Otherwise default to TOURNAMENT.

7. **The rally history tab and the "Score updated" timestamp are not delayed.** CONFIRMED.
   The `history` tab (`SportCloudMatchFeedScreen.tsx:124`) shows the live rally list. The video unmounts on that tab, so this matches R3 ("on the watch tab"), but a viewer who flips tabs sees ahead of the video. The watch tab's `Score updated <feed.updatedAt>` notice also changes as soon as a point is scored.
   Fix (optional): use the guarded `updatedAt`, or hide it while guarding.

8. **Unsigned PUBLIC playback after the audience narrows.** PLAUSIBLE; same as cricket.
   A PUBLIC racquet stream keeps `requireSignedURLs=false`. If the competition later becomes PRIVATE or unpublished, RLS hides the row, but anyone who already has the HLS URL can keep watching.
   Fix (existing cricket follow-up): when visibility or audience changes, PUT the input with signing on.

9. **A cascade delete of a sport match removes a live stream row without ending the Cloudflare input.** PLAUSIBLE; same pattern as cricket `on delete cascade`.
   The input then keeps running and its minutes are not counted.
   Fix (later): use `on delete restrict` for active streams, or end the stream before the delete.

### Verified (no finding)

- **Migration, definer functions:** every new `security definer` function has `set search_path = ''` and fully qualified names.
- **Migration, grants:**
  - `sport_match_stream_sport`, `stream_billing_owner_for_sport` and `get_stream_billing_owner_for_sport`: service_role only.
  - `is_sport_competition_insider`: no client grant.
  - `can_stream_sport_match` (both schemas): authenticated only; `auth.uid() is not null` guard; delegates to the existing `can_score_sport_scoring_match` (managers, fixture officials, standalone creator).
  - `can_view_sport_match_stream`: anon and authenticated, like the cricket one; `app_private` is not exposed by PostgREST (`config.toml` schemas = public, graphql_public).
- **Read policy:** the cricket branch is exactly `app_private.can_view_match_stream(match_id, visibility)` and the roles are unchanged (`alter policy` keeps `to anon, authenticated`).
- **Guest access:** guests reach only PUBLIC streams whose match has a competition that is PUBLIC and PUBLISHED/LIVE/COMPLETED/ARCHIVED. That is the same condition that puts the match in `sport_public_live_snapshots`. Friendlies never reach guests (`m.competition_id is not null`).
- **FOLLOWERS:** blocked twice, by the check constraint `match_streams_racquet_no_followers` and by the function's `p_visibility in ('PUBLIC','TOURNAMENT')`.
- **Billing owner:** set by the insert trigger from the match (`coalesce(competition.owner_account_id, match.created_by)`; both NOT NULL, on delete restrict), never from the writer. The sport and match mismatch is rejected in the trigger.
- **Reports:** `NOT_THIS_MATCH` is added and `NOT_CRICKET` is kept. `can_report_match_stream` branches like the policy and keeps its grants.
- **Ops view:** stage 1 columns are unchanged in order and type (`match_status` is still text); new columns are at the end; left joins; service_role only.
- **Constraint DO blocks:** they find the single check on `sport` / `reason` by column via `pg_constraint` and raise if there is not exactly one. The new checks hold for all existing (cricket, match_id NOT NULL) rows. The partial unique index has the same predicate as stage 1. Applied migrations are not edited.
- **stream-create:**
  - Bad `sport` type: INVALID_REQUEST. Sport not in `STREAMING_SPORTS`: SPORT_NOT_AVAILABLE (400). Racquet FOLLOWERS is refused. All three happen before any lookup.
  - `canStream` runs before `getMatch`/`getSportMatch`, so there is no existence leak. A cricket id sent with sport BADMINTON fails on `can_stream_sport_match`.
  - The sport mismatch check, finished-match check and friendly-PUBLIC refusal run after authorisation.
  - Active-stream, moderation and billing lookups use the right column.
  - Cricket requests without `sport` follow the old path and insert `match_id` + CRICKET.
- **credentials / end:** `loadAuthorisedStream` authorises racquet rows with `can_stream_sport_match`.
- **Logging and secrets:** no secrets are logged (the only logger is `runtime.mjs` with event fields). The publisher reads only the network kind from connection messages, which may echo the ingest URL.
- **`lib/auth/returnTo.ts`:** the new regex is anchored, has a fixed sport first segment and a fixed `feed|watch` tail, and allows no query, `//` or scheme. No open redirect.
- **Guest page `watch.tsx`:** the stream is read under RLS, so an invisible stream looks the same as no stream. The score loads only after a visible stream exists, and the guest score comes from the already-public snapshot table. Guests get the WATCH action only for ids that the RLS-filtered `useLiveVideoMatchIds` returned.
- **Subscriptions:** `useMatchStream`, `useRacquetScoreSnapshot` (guest channel and `sportScoringApi.subscribe`) and `useLiveVideoMatchIds` (interval) clean up on unmount and dependency change. Stale responses are dropped with version counters. There is no per-card channel. `sport_public_live_snapshots` is in `supabase_realtime`.
- **Spoiler guard:** the generic keyed push keeps cricket's dedupe behaviour. The racquet panel key includes the event count and the last sequence, so undo and corrections are delayed. The "Show live score" switch bypasses both the overlay and the panels.

### Not verified

- Real Supabase: whether anon running the OID-bound `app_private` policy helper works on hosted (the same assumption as cricket), and Realtime `postgres_changes` filtering on `sport_scoring_match_id` under RLS for anon.
- Device: SMOOTH_60 on Android hardware, network-change events from the publisher library, and Cloudflare meta for racquet inputs.

---

## YouTube streaming review, 2026-12-16

Scope: uncommitted phase 1 + phase 2 YouTube change (OAuth connect/callback, `_shared/youtube/**`, migration `20261217090000_youtube_streaming.sql`, stream-create/credentials/playback/end/sweep, YouTube player and Connect card, burn-in, `packages/rtmp-publisher` overlay fork). Checked against `youtube-streaming-requirements.md` and `youtube-research-platform.md`.

Gate: `npm run build:check` **passed** (exit 0). Lint 0 errors, 3 warnings (all `components/streaming/youtube/youtubeConnect.ts:1,28`: duplicate import of `contract.ts`, import in module body). Typecheck clean. Vitest **224 files, 1736 tests passed**. Env and architecture checks passed. Web export OK.

### High

**H1. OAuth connect link can attach the victim's channel to the attacker's account (login CSRF). PLAUSIBLE.**
`youtube-oauth-callback/handler.mjs:34-81` binds the connection only to `pending.account_id` from the state. Nothing ties the browser that finishes consent to the SportStage session that started it.
Scenario: the attacker calls `youtube-connect {action:'start'}` and sends the Google consent URL to an organiser ("connect your channel to SportStage"). The organiser approves with their own Google account. The callback saves *their* refresh token on the *attacker's* account. The attacker can then go live on the organiser's channel with any content. Two more facts make this worse: `channel_id` is not unique, and the state lasts 10 minutes.
Fix: do not activate the connection in the callback. Store it as pending with a one-time completion nonce, and put the nonce only in the redirect (`sportstage://youtube-connected?status=…&c=…`, web `?youtube=…&c=…`). Require `youtube-connect {action:'complete', nonce}` with a JWT whose user equals `account_id` before the row is used. A victim's device then carries the victim's session, and completion fails. At minimum, show the channel title and ask for confirmation in the initiating app before `live_ready` is used.

### Medium

**M1. A YouTube failure that is not a provider error aborts the whole sweep, Cloudflare included. CONFIRMED (code reading).**
`stream-sweep/handler.mjs:43` runs `reconcileYouTube` inside the sweep's single try. `forEachWithConcurrency` rethrows non-`ProviderError`s. Two examples: `cipher.decrypt` throws a plain `Error` (`_shared/youtube/crypto.mjs:54`, for instance after a `YOUTUBE_TOKEN_KEY` rotation or a corrupt row), and `StoreError` comes from `getConnectionById` / `listActiveYouTubeStreams`. Either one makes the run return 503 before Cloudflare expiry and over-budget ends happen. `endStream` → `endYouTubeBroadcast` (`lifecycle.mjs`) rethrows the same errors from the expiry loop.
Scenario: one undecryptable organiser connection stops every Cloudflare stream from being expired, every minute, indefinitely.
Fix: wrap `reconcileYouTube` in its own try/catch so it logs and continues, and count any per-channel error as `failed`. In `endYouTubeBroadcast`, treat decrypt or connection errors as `'unreachable'`.

**M2. Disconnecting erases "blocked", so a blocked organiser falls back to the SportStage channel (circumvention). CONFIRMED (logic).**
`live_blocked` lives only on `app_private.youtube_connections`. `youtube-connect` disconnect deletes the row (`youtube-connect/handler.mjs:122`). After that, `chooseYouTubeChannel` (`_shared/youtube/provision.mjs:26-32`) sees no connection and routes to the fallback. The research (§3, risk 3) says routing a restricted organiser to our channel can endanger the SportStage channel.
Fix: keep a tombstone after disconnect: account_id, channel_id, blocked_at. Refuse the fallback for that billing owner until a fresh connect shows the channel is no longer blocked. Also refuse the fallback when any account connects a channel_id that is recorded as blocked.

**M3. `refresh` has no throttle and can exhaust the shared YouTube quota. CONFIRMED.**
`youtube-connect/handler.mjs:88-106` runs `checkLiveReadiness` on every call: a throwaway broadcast insert plus delete, 2 units. There is no rate limit. A signed-in user with any connected channel can loop about 5,000 calls and use up the project's 10,000 units per day. stream-create, credentials, end and sweep then fail for every organiser until the reset. Each call also creates and deletes a broadcast on the user's channel.
Fix: throttle on `checked_at`, for example at most one check per 60 s and about 20 per day per account. Enforce it in SQL (`youtube_update_connection`) or in the handler before calling Google.

**M4. The fallback cap (8) is check-then-insert with no database enforcement. PLAUSIBLE.**
`provision.mjs:37` counts active SPORTSTAGE rows. `stream-create/handler.mjs:92-103` inserts afterwards. The fallback re-route in `provisionYouTube` (the `chooseFallback` call, then `updateStream`) has the same gap.
Scenario: concurrent creates at the start of a tournament pass the check together. The channel exceeds 8 and reaches YouTube's limit of 10, and further creates fail with provider errors instead of the friendly "busy" message.
Fix: do the count and the insert/update inside one SQL function under `pg_advisory_xact_lock(hashtext('youtube_fallback'))`, or use a slot table with 8 rows claimed by a unique key.

### Low

**L1. Orphaned public broadcast when the database write fails after `createLive`. CONFIRMED.** `provision.mjs:123` (`const updated = await store.updateStream(...)`): if that throws, the broadcast and stream on YouTube are never deleted, and the row stays CREATED with no video id. A retry creates another broadcast. The sweep cannot delete these orphans because it only knows stored ids. Subscribers of the organiser's channel see a scheduled public broadcast. Fix: wrap the update in try/catch, call `youtube.deleteLive(channel, created)`, then rethrow.

**L2. `ensureProvisioned` ignores `YOUTUBE_ENABLED`.** `stream-create/handler.mjs`, `ensureProvisioned`, checks only `deps.youtube`, not `.enabled`. An existing CREATED YouTube row without a video id is still provisioned after the switch is turned off. Fix: answer `youtubeUnavailable` when `!deps.youtube.enabled`.

**L3. The sweep can skip newer YouTube rows.** `_shared/streaming/store.mjs` `listActiveYouTubeStreams` applies `.limit(limit)` (oldest first) before filtering for `youtube_video_id`. With more than SWEEP_BATCH_SIZE active rows, or many CREATED rows without a video, newer broadcasts are never reconciled. Fix: put `.not('youtube_video_id','is',null)` in the query, and page through or rotate the order.

**L4. `burned_in_score` sticks on a reused row.** stream-create returns the existing active row (`findActiveStream`) and ignores `burnedInScore`. If an Android phone with burn-in on hands over to an iPhone, or to a phone with burn-in off, viewers' score bars stay hidden (both providers) while the video has no score. Fix: update `burned_in_score` when the row is reused or credentials are fetched, or have the publisher report it.

**L5. The native player WebView allows top-frame `data:` navigation.** `components/streaming/youtubeEmbed.ts:160`. It isn't needed, and it would let a navigation replace the player page with arbitrary HTML. Fix: allow only `about:blank` and our origin.

**L6. Unused `openid email` scopes.** `_shared/youtube/constants.mjs:126` requests them, but nothing reads the ID token or email. Remove them for data minimisation and an easier Google verification and audit.

**L7. `YouTubeApiError` message uses Google's raw reason.** `_shared/youtube/errors.mjs:122` builds the message before the reason is sanitised. Today only `.reason` is logged. Use the sanitised value in the message too.

**L8. Fork, Android: executor race on dispose.** `HybridRtmpPublisherView+Overlay.kt:38-43,66` vs `160-170`: `setOverlay` can get the executor, then `releaseOverlay` shuts it down, and `execute` throws `RejectedExecutionException` on the JS/Nitro thread. Fix: catch `RejectedExecutionException`, or check the generation under `overlayLock`. Everything else is sound: bitmap ownership (a copy is handed to the filter, and the previous bitmap is recycled after the swap), generation checks, and deletion limited to `cacheDir` via `canonicalPath`. `decodeFile` reads any app-readable path that JS gives it, but only into the encoder.

**L9. Fork, iOS: overlay updates can apply out of order.** `HybridRtmpPublisherView+Overlay.swift:75,94`: each update is a separate unstructured `Task`, so a clear followed by a set, or two quick sets, can reach the ScreenActor out of order and leave a stale overlay. `deleteIfTemporary` (`:147-153`) uses a prefix without a trailing separator and does not resolve symlinks. That stays inside the app container, so it is harmless. JS does not call this on iOS yet. Fix: serialise through one actor-isolated queue that keeps only the latest spec.

**L10. Lint warnings** in `components/streaming/youtube/youtubeConnect.ts:1,28`.

### Verified OK

- State: 32 random bytes, stored as SHA-256 only, 10-minute expiry also enforced by a check constraint, consumed atomically (`update … where consumed_at is null and expires_at > now() returning`), PKCE S256, and at most 5 states per account.
- Redirect: `YOUTUBE_WEB_RETURN_URL` comes only from the environment (https, with a default). `returnTo` is the enum `native|web`. There is no user-controlled redirect target. The callback sends `no-store` and `no-referrer`, and its error pages are static text under a CSP.
- Scope: the callback checks `youtube.force-ssl` and revokes the grant when it is missing. It also revokes when the account has no channel.
- AES-256-GCM: the key is validated as 32 bytes, each encryption gets a random 12-byte IV, and `account_id` is bound as AAD. Tokens never appear in responses, URLs or logs (the logs carry call kinds, statuses and reasons). Disconnect revokes at Google, clears the cache, then deletes the row.
- Migration: the new tables are in `app_private` with RLS on and no client grants. The definer RPCs use `search_path=''` and execute is granted to service_role only. `get_my_youtube_connection` is limited to `auth.uid()` and returns no tokens. Client column grants exclude `youtube_stream_id`, `youtube_connection_id` and `youtube_made_for_kids`. The provider constraint swap looks up the name and fails loudly. The new checks pass for existing Cloudflare rows, because every new column is null and `burned_in_score` defaults to false. The YouTube rows are restricted to PUBLIC. `request_stream_sweep` matches stage 1 apart from the YouTube clause, and its grants are unchanged. Applied migrations are not edited.
- Streams: `canStream` runs before any lookup. YOUTUBE requires PUBLIC and a boolean `madeForKids`. A blocked channel never falls back, in both the choice and provisioning paths. Playback refuses HLS for YouTube rows after `canViewStream`. The Cloudflare paths are unchanged apart from the provider branch. The sweep lists at most 50 ids per call, one call per channel.
- Client: the player HTML builds `videoId` from a validated id plus an escaped script literal. Messages from the WebView are parsed defensively. Top-frame https links open outside the app. Nothing is drawn over the player: the score bar is below it with `placement="below"`, and the caption and attribution are below it too. Attribution links go to the YouTube Terms and Google Privacy. The minimum size is 200 px. The Connect card uses `openAuthSessionAsync` (system browser) on native and a full redirect on web. The consent URL is checked to be Google's. The return status is whitelisted. Burn-in labels never use player names (racquet shows "Side A/B" or team names). `burnedInScore` hides the viewer bar for both Cloudflare and YouTube.

### Not verified

- **The native fork has not been compiled** (EAS build in progress) or tested on a device. iOS overlay is explicitly untested. The RootEncoder `ImageObjectFilterRender.setImage` texture release on repeated updates is unverified.
- No live Google calls: readiness reasons, `invalidTransition` / `redundantTransition` handling, and the 1-unit quota table (research dated 2026-12-03) are taken from the docs.
- WebView `isTopFrame` behaviour on older Android WebView versions. If it is undefined there, the youtube.com sub-frame would be treated as external.
