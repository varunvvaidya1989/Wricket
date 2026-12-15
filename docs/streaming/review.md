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
