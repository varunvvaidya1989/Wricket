# Live video backend setup

Backend for [lightweight live streaming](../lightweight-live-streaming-plan.md) and [scaling stage 1](scaling-plan.md): the `match_streams` table, the `stream-*` Edge Functions using Cloudflare Stream, and the live score fan-out over Supabase Realtime Broadcast. Everything stays dark until the app is built with `EXPO_PUBLIC_ENABLE_LIVE_VIDEO=true`. Clients use the score fan-out only with `EXPO_PUBLIC_LIVE_BROADCAST=true`.

**Nothing here has been applied to a hosted project.** Each release step below needs the product owner's go-ahead. `20261214100000_match_streams.sql` is already applied to production. Don't edit it.

## What's included

| Piece | Path |
|---|---|
| Migrations | `supabase/migrations/20261214100000_match_streams.sql` (applied), `supabase/migrations/20261215090000_streaming_scale_stage1.sql` (stage 1) |
| Functions | `supabase/functions/stream-create`, `stream-credentials`, `stream-end`, `stream-webhook`, `stream-sweep`, `stream-playback`, `stream-admin-end` (`index.mjs` wiring, `handler.mjs` pure logic, `handler.d.mts` types) |
| Shared code | `supabase/functions/_shared/streaming/`: Cloudflare adapter, playback signer (`signing.mjs`), stream lifecycle (`lifecycle.mjs`), webhook auth, store, HTTP helpers, runtime wiring |
| Tests | `lib/streaming/match-streams-migration.test.ts`, `lib/streaming/streaming-scale-migration.test.ts` (PGlite: **every** migration applied in order on top of Supabase stand-ins), `supabase/functions/**/*.test.ts` |

## Data model and access

`public.match_streams` holds one row per Cloudflare live input. It stores `provider_input_id` but **never ingest keys**: `stream-credentials` fetches the key from Cloudflare each time.

**Who may stream.** `app_private.can_stream_cricket_match(match_id)`, called through the `public.can_stream_cricket_match` wrapper with the user's JWT. It returns true for:
- an organiser or co-organiser of the match's tournament (`can_manage_cricket_tournament`);
- an active tournament member with role OWNER, ADMIN or SCORER. This is the same rule the scoring commands use. There's no per-match scorer assignment, so any active tournament scorer can stream any match in that tournament;
- the creator of a standalone (friendly) match.

**Who may watch.** Read access is controlled by RLS through `app_private.can_view_match_stream(match_id, visibility)`. A stream never reaches more people than its match:

| Stream visibility | Visible to |
|---|---|
| PUBLIC | Signed-in users, if the match is PUBLIC and its tournament is PUBLIC (or it's a friendly). Signed-out guests only if the match is PUBLIC and the tournament has `guest_viewing` on. This is the guest-workspace rule. Otherwise it falls back to the TOURNAMENT audience. |
| TOURNAMENT | Active tournament members, team members (either team in the match, or any team in the tournament), and anyone who may stream it. |
| FOLLOWERS | The TOURNAMENT audience, plus active followers of the match or the tournament. |

**Columns.** Clients can select only the contract columns: `id, match_id, sport, status, visibility, playback_url, replay_url, started_at, ended_at, created_at, end_reason`. These columns are server only:
- `provider_input_id`, `created_by`, `recording_id`, `updated_at`, `status_changed_at`;
- `billing_owner_id`, the account whose minutes the stream uses;
- `end_note` and `ended_by`, the admin's free-text reason and who ended the stream;
- `last_error_code` and `last_error_at`, the last Cloudflare `live_input.errored`.
- `moderation_cleared_at` is server-only. An ADMIN-ended stream blocks new streams for the match until support sets this timestamp on the ended row. The end reason and audit note stay on the row.

**End reason** (`end_reason`, contract `StreamEndReason`). It is set whenever a stream reaches ENDED or FAILED, and a check constraint makes it present exactly then. The values are:
- `USER`: stream-end.
- `ADMIN`: stream-admin-end.
- `ALLOWANCE`: the sweep, after the minutes ran out.
- `EXPIRED`: the sweep (reconnect timeout, never connected, past 6 h), or the webhook's max-duration end.
- `PROVIDER`: creation failed (FAILED).

A trigger fills in `USER` for ENDED and `PROVIDER` for FAILED if a writer leaves the reason empty. This covers functions deployed before the migration. Rows that existed before stage 1 were backfilled the same way.

**Writes.** Clients can't write: there are no insert, update or delete policies or grants. Only the service role writes, through the Edge Functions.

**Other rules.**
- A partial unique index allows only one active (CREATED, LIVE or RECONNECTING) stream per match.
- The table is in the `supabase_realtime` publication for `streamApi.subscribeToMatch`.
- `anon` gets EXECUTE on the policy helpers only. It does **not** get USAGE on `app_private`. Postgres binds a policy's function when the policy is created, so guest reads work without it. Tests assert this.
- Triggers keep `updated_at`, `status_changed_at` (the sweep measures RECONNECTING time from it), `billing_owner_id` (always derived from the match, never taken from the writer) and the `end_reason` default up to date.

## Live score fan-out (Realtime Broadcast)

Contract: `lib/live/matchFeedContract.ts`. Database triggers send **one** message per change with `realtime.send(payload, event, topic, private => true)`. The payload is exactly one `MatchFeed*Message` object (camelCase, with `matchId` always present). It is never wrapped.

| Change | Topic | Event | Payload |
|---|---|---|---|
| `match_events` insert | `match-feed:<match_id>` | `event` | `{ matchId, event: { id, match_id, sequence, kind, payload, created_at, client_event_id } }` |
| `match_events` delete | `match-feed:<match_id>` | `event_removed` | `{ matchId, id, sequence }` |
| `match_snapshots` insert or real update | `match-feed:<match_id>` | `snapshot` | `{ matchId, inningsId, runs, wickets, legalBalls, latestSequence, updatedAt }` |
| `matches` update of status, result, toss, teams, rules or visibility | `match-feed:<match_id>` | `match` | `{ matchId, status, updatedAt }` |
| `matches` status change (or insert) of a PUBLIC match | `live-matches` | `match` | same |

Notes on the table:
- The snapshot fields come from the scoreboard JSON: `innings_id` becomes `inningsId`, `total_runs` becomes `runs`, `total_wickets` becomes `wickets` and `legal_balls` becomes `legalBalls`. Numbers are read defensively: anything that isn't a number becomes 0.
- `latestSequence` is `match_snapshots.latest_sequence`.
- `matches.current_sequence` moves on every ball, so it is **not** a trigger column.

**Scoring is never blocked.** Every send runs inside its own exception block. If it fails, the database logs a `raise warning` and the scoring write commits normally. A test makes `realtime.send` throw and checks this.

**Deletes and sequences.** Undo and corrections append new events (`BALL_CORRECTED`, `SCORE_ADJUSTED`) with `sequence = matches.current_sequence + 1`. If a backend operation removes an event from a match that still exists, the trigger sends `event_removed`. Deleting the whole match skips those messages. Clients have no delete policy.

**Authorization** (RLS on `realtime.messages`):
- **Receive.** A viewer may join `match-feed:<id>` exactly when they can read that match's row under its own RLS today. The check is `app_private.can_receive_match_feed`, a security-*invoker* function over `public.matches`. Today that gives the same audience as `match_events` and `match_snapshots`: guests (anon) see PUBLIC matches, and every signed-in user sees every match (`*_read_all_users`). A PGlite test compares joining against reading `match_events` for anon, a stranger, a member and an organiser on public, private and friendly matches. Anyone (anon and authenticated) may join `live-matches`. Malformed topics are refused.
- **Never send.** A restrictive INSERT policy stops anon and authenticated from sending (or storing) on any `match-feed:*` or `live-matches` topic.
- **Guard.** A restrictive SELECT guard keeps the feed topics exact even if someone later adds a broad permissive policy on `realtime.messages`. A test adds `using (true)` policies to prove this.
- **Local databases.** The migration creates the triggers only when `realtime.send(jsonb, text, text, boolean)` exists, and the policies only when `realtime.messages` and `realtime.topic()` exist. Where there is no `realtime` schema, nothing changes.
- **Not tested.** Testing used a stub `realtime` schema that records calls and mimics Realtime's join probe. **No real Realtime server was exercised.**

### Enabling Realtime private channels (after go-ahead)

1. Apply the migration. It creates the policies on `realtime.messages`. RLS is already enabled there; don't add `alter table realtime.messages enable row level security`, because it fails with `must be owner`.
2. Clients join with `supabase.channel(topic, { config: { private: true } })`. Private broadcasts reach only private channels. Messages sent by the database reach only subscribers of the private channel.
3. Leave **"Allow public access"** in Realtime Settings **on** for now. Today's `postgres_changes` subscriptions (flag off) use public channels. Our topics are private, so public channels with the same name don't receive them, and the restrictive policies stop anyone sending to the private ones. Turn public access off only after every client uses private channels.
4. Realtime creates the daily `realtime.messages` partitions when a client connects. If no client has connected that day, `realtime.send` only logs `WarnSendingBroadcastMessage` and scoring continues.
5. Realtime caches a client's access until it reconnects or refreshes its JWT. A match changing from PUBLIC to PRIVATE keeps already-joined guests subscribed until then.

## Spend controls

- **Billing owner**: the tournament's `created_by`, or the match's `created_by` for a friendly (`app_private.stream_billing_owner`).
- **Allowance**: `app_private.stream_allowances(account_id, monthly_minutes)`. If there's no row, the default is `STREAM_LIMITS.defaultMonthlyMinutes` (600). To change an account's allowance in SQL: `insert into app_private.stream_allowances(account_id, monthly_minutes) values ('<uuid>', 1200) on conflict (account_id) do update set monthly_minutes = excluded.monthly_minutes, updated_at = now();`.
- **Usage**: `app_private.stream_minutes_used(account, at)` counts the minutes the account's streams were live in the **UTC calendar month** containing `at`. Each stream counts from `started_at` to `coalesce(ended_at, at)`, clipped to the month. A stream that runs over midnight on the 1st is split between the two months. Tests cover this. RECONNECTING time counts, because the stream isn't ended.
- **Service-role RPCs** (clients get no EXECUTE): `get_stream_billing_owner(match)`, `get_stream_usage(account)` and `list_over_budget_streams(limit)`. `get_stream_usage` returns allowance, used (rounded up to whole minutes), remaining and `period_ends_at` (00:00 UTC on the 1st of next month).
- **Limits**:

| Rule | Where | Result |
|---|---|---|
| ≥ `createsPerUserPerHour` (10) streams created by the caller in the last hour | stream-create (new streams only) | 429 `RATE_LIMITED` |
| No minutes left (`remaining ≤ 0`) | stream-create (new streams only) | 429 `MINUTES_BUDGET_EXCEEDED` + `usage` |
| Used > allowance + `budgetGraceMinutes` (5) | stream-credentials | 429 `MINUTES_BUDGET_EXCEEDED` + `usage` |
| Used > allowance + grace while LIVE/RECONNECTING | stream-sweep | input disabled, ENDED with `ALLOWANCE` |

`stream-create` returns `{ stream, usage }` for both new and existing streams. It returns an existing active stream without the rate and budget checks.

## Function behaviour

| Function | Behaviour |
|---|---|
| `stream-create` | Auth, then permission, then the match must exist and not be COMPLETED/ABANDONED. If there is an active stream, it is returned unchanged with usage. **Visibility can't be changed on an active stream.** For a new stream it checks the rate limit and minutes, inserts the row first (the unique index settles races), then creates the Cloudflare live input with `recording.requireSignedURLs` = `visibility !== 'PUBLIC'`. If Cloudflare fails, the row becomes FAILED/`PROVIDER`. If a concurrent request attached its input first, the extra input is deleted. The response never contains ingest details. |
| `stream-credentials` | Auth, then permission. The stream must be active, under the 6 h limit, and the paying account must be within allowance + grace. It fetches `rtmps.url` and `rtmps.streamKey` from Cloudflare and returns them with `Cache-Control: no-store` and `expiresAt` = now + 5 min. |
| `stream-end` | Auth, then permission. It disables the live input, then sets ENDED with `end_reason` USER, `ended_at` and `ended_by`. **On an already ENDED or FAILED stream it is a harmless 200 that returns the row unchanged**: no Cloudflare call and no write. If Cloudflare can't be reached, the stream stays active and the caller should retry. |
| `stream-playback` | Auth, then the stream must be readable by the caller under `match_streams` RLS. This is checked with the caller's JWT; if it isn't readable the response is 404 `NOT_FOUND`, so existence isn't revealed. Then it builds the URL for `kind` `live` (the input; the stream must be active, otherwise 409) or `replay` (the latest recording, otherwise 404). **PUBLIC streams return their plain, CDN-cacheable URL** (choice: one call works for every stream, and no signing secrets are needed). TOURNAMENT and FOLLOWERS streams return a URL with a token signed locally, valid for `playbackTokenMinutes` (240). `expiresAt` is returned in both cases. Missing signing secrets give 503 `PROVIDER_UNAVAILABLE` (non-public streams only). There is no Cloudflare call per viewer. |
| `stream-admin-end` | Auth, then the caller must be in `app_private.platform_admins` (`public.is_stream_platform_admin()` with the caller's JWT). Needs `{ streamId, reason }`, with a reason of 1–500 characters. Ends any stream like stream-end, with `end_reason` ADMIN. The reason (`end_note`) and the admin (`ended_by`) are stored server-side only. Idempotent. |
| `stream-webhook` | No user auth. `connected` sets LIVE. `disconnected` and fatal `errored` set RECONNECTING (from LIVE only). **Every** `live_input.errored` records `last_error_code` (`ERR_UNKNOWN` if the code is missing or malformed) and `last_error_at`, even on ended streams. Non-fatal errors still don't change the status. A `connected` event after 6 h ends the stream (EXPIRED). Unknown inputs and events get 200. Ended streams are never revived. |
| `stream-sweep` | Called by pg_cron every minute with `Authorization: Bearer <STREAM_SWEEP_SECRET>`. It ends active streams that are RECONNECTING for more than 3 min, CREATED and never connected for 15 min, or past 6 h (all EXPIRED), or past allowance + grace (ALLOWANCE). It handles up to **100** rows per run, **5** at a time. For each row it re-reads the row (and the usage, for the allowance rule), disables the input, then sets ENDED. If Cloudflare can't be reached it leaves the row for the next run. The pg_cron pre-check (`app_private.request_stream_sweep`) now also wakes up for over-allowance streams. |

Errors use the contract shape `{ error, code }`. `MINUTES_BUDGET_EXCEEDED` also carries `usage`.

| HTTP status | Code |
|---|---|
| 400 (also 405 wrong method, 413 body too large) | `INVALID_REQUEST` |
| 401 | `UNAUTHENTICATED` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND` |
| 409 | `ALREADY_ENDED` |
| 429 | `RATE_LIMITED`, `MINUTES_BUDGET_EXCEEDED` |
| 503 (missing configuration, backend failure) and 502 (Cloudflare failure) | `PROVIDER_UNAVAILABLE` |

**Streams created before stage 1 stay unsigned.** Their live inputs were created without `recording.requireSignedURLs`, so a TOURNAMENT or FOLLOWERS stream from before this migration, and its recordings, still play from the plain URL for anyone who has it. The app always asks `stream-playback` for non-public streams, so it never shows the plain URL itself. To close the gap for existing recordings, find the affected inputs with `select provider_input_id from match_streams where visibility <> 'PUBLIC' and created_at < '2026-12-15'`, list each input's recordings with `GET /stream/live_inputs/$INPUT_UID/videos`, and run this once per recording:

```
curl -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/stream/$VIDEO_UID"   -H "Authorization: Bearer $CLOUDFLARE_STREAM_API_TOKEN" -H "Content-Type: application/json"   --data '{"requireSignedURLs": true}'
```

For a still-active input, `PUT /stream/live_inputs/$INPUT_UID` with `{"recording":{"mode":"automatic","requireSignedURLs":true}}` does the same for live playback and future recordings.

Error messages and logs never include provider responses, tokens, keys or signed URLs.

`verify_jwt = false` for every stream function in `config.toml`. The user functions check the caller themselves, with `auth.getUser(token)` and RPCs or RLS reads under the caller's JWT. This also works with asymmetric JWT signing keys, which the gateway check does not support.

## Moderation and operations

- **Reports.** Viewers call `streamApi.report` to add a row to `public.stream_reports`: `stream_id`, `reporter_id` (defaults to `auth.uid()`), `reason` (contract `StreamReportReason`), `details` (up to 500 characters), and `unique (stream_id, reporter_id)`.
  - Only authenticated users can insert, and only for a stream they can view. `reporter_id` can't be inserted, and the policy checks it as well.
  - The client upserts with `onConflict: 'stream_id,reporter_id', ignoreDuplicates: true` (ON CONFLICT DO NOTHING). Postgres requires SELECT privilege on the conflict columns for this, and checks the new row against SELECT policies. So authenticated users may select **only `stream_id, reporter_id` of their own reports**. Reason, details and other people's reports are not readable.
  - There is no update or delete. A test runs the PostgREST-shaped statement.
  - `resolved_at`/`resolved_by` are for moderators (service role or SQL).
- **Platform admins.** Add one with `insert into app_private.platform_admins(user_id, note) values ('<uuid>', 'why');`.
- **Ops view.** Query `select * from app_private.stream_ops;` as the service role or in the SQL editor. It lists the active streams with match, tournament, owner, billing owner, minutes live, the owner's minutes used and allowance, open reports, and the last error.

## Secrets (Edge Function secrets only, never `EXPO_PUBLIC_`)

| Secret | Used by | Where it comes from |
|---|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | all | Cloudflare dashboard |
| `CLOUDFLARE_STREAM_API_TOKEN` | all | Account API token with **Stream: Edit** permission only |
| `CLOUDFLARE_STREAM_CUSTOMER_CODE` | all | The `<CODE>` in `customer-<CODE>.cloudflarestream.com` (Stream dashboard). A `customer-` prefix is stripped. |
| `CLOUDFLARE_STREAM_SIGNING_KEY_ID` | stream-playback | `result.id` from creating a signing key (below) |
| `CLOUDFLARE_STREAM_SIGNING_JWK` | stream-playback | `result.jwk` from creating a signing key: the base64 value exactly as returned. Raw JWK JSON also works. This is an RSA **private** key. |
| `CLOUDFLARE_STREAM_WEBHOOK_SECRET` | stream-webhook | `secret` returned when registering the Stream webhook (below) |
| `CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET` | stream-webhook | A random value you choose and enter on the Notifications webhook destination |
| `STREAM_SWEEP_SECRET` | stream-sweep | A random value of at least 32 characters, e.g. `openssl rand -hex 32`. Also stored in Vault as `stream_sweep_secret` (below). |

Supabase supplies `SUPABASE_URL` itself, plus either `SUPABASE_SECRET_KEYS`/`SUPABASE_PUBLISHABLE_KEYS` or `SUPABASE_SERVICE_ROLE_KEY`/`SUPABASE_ANON_KEY`.

If any secret is missing, the functions return `503 PROVIDER_UNAVAILABLE`. They don't crash. stream-playback still serves PUBLIC streams without the signing secrets.

### Creating the signing key (once per Cloudflare account, after go-ahead)

```sh
curl -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/stream/keys" \
  -H "Authorization: Bearer $CLOUDFLARE_STREAM_API_TOKEN"
```

Cloudflare shows the `pem` and `jwk` values **only once**. Store `result.id` as `CLOUDFLARE_STREAM_SIGNING_KEY_ID` and `result.jwk` as `CLOUDFLARE_STREAM_SIGNING_JWK` straight away with `supabase secrets set`. Don't paste them anywhere else.

An account can have up to 1,000 keys. To rotate: create a new key, update both secrets, then revoke the old one with `DELETE /stream/keys/{id}`. Revoking a key invalidates every token signed with it.

## Enabling (after go-ahead)

1. Apply the migrations: `supabase db push` against the target project. For stage 1, see "Enabling Realtime private channels".
2. Set the secrets: `supabase secrets set CLOUDFLARE_ACCOUNT_ID=... ...`, including the signing key.
3. Deploy: `supabase functions deploy stream-create stream-credentials stream-end stream-webhook stream-sweep stream-playback stream-admin-end`. Deploy after the stage 1 migration: the new functions read columns and RPCs that the migration adds.
4. Schedule the sweep:
   1. Enable the `pg_cron` and `pg_net` extensions (Dashboard → Database → Extensions).
   2. Store the sweep URL and secret in Vault. Use the same secret value as `STREAM_SWEEP_SECRET`:
      ```sql
      select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/stream-sweep', 'stream_sweep_url');
      select vault.create_secret('<STREAM_SWEEP_SECRET>', 'stream_sweep_secret');
      ```
   3. If the extensions were already enabled when the first migration ran, it has already created the `sportstage-stream-sweep` job. Otherwise create it:
      ```sql
      select cron.schedule('sportstage-stream-sweep', '* * * * *', 'select app_private.request_stream_sweep()');
      ```
   4. Check it with `select jobname, schedule, active from cron.job where jobname = 'sportstage-stream-sweep';`.

   `app_private.request_stream_sweep()` makes an HTTP call only when some active stream may be due (expiry or allowance), and only when both Vault secrets exist.
5. Register the **Stream webhook**, used for recording ready. There's one per Cloudflare account, so check that nothing else uses it first.
   ```sh
   curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/stream/webhook" \
     -H "Authorization: Bearer $CLOUDFLARE_STREAM_API_TOKEN" -H "Content-Type: application/json" \
     --data '{"notificationUrl":"https://<project-ref>.supabase.co/functions/v1/stream-webhook"}'
   ```
   Store `result.secret` as `CLOUDFLARE_STREAM_WEBHOOK_SECRET`.
6. Set up the **live input notifications**, used for connected, disconnected and errored events:
   1. In the Cloudflare dashboard, go to Notifications → Destinations → Webhooks and create a webhook. Use the same URL and set the secret to `CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET`.
   2. Go to All Notifications → Add → Stream → **Stream Live Input**. Attach the webhook and leave Input IDs blank.
7. Build the app with `EXPO_PUBLIC_ENABLE_LIVE_VIDEO=true` (and `EXPO_PUBLIC_LIVE_BROADCAST=true` for the score fan-out) for the pilot.

## Cloudflare API details used

These were checked against developers.cloudflare.com on 2026-12-14:

- **Create a live input.** `POST /accounts/{account}/stream/live_inputs` with `recording: { mode: 'automatic', timeoutSeconds, requireSignedURLs }`, `preferLowLatency: true`, `deleteRecordingAfterDays` (minimum 30) and `meta`. [API reference](https://developers.cloudflare.com/api/resources/stream/subresources/live_inputs/methods/create/): `recording.requireSignedURLs` "Indicates if a video using the live input has the `requireSignedURLs` property set. Also enforces access controls on any video recording of the livestream with the live input."
- **Live playback by input id uses the input's settings.** [Watch a live stream](https://developers.cloudflare.com/stream/stream-live/watch-live-stream/): "When viewing a live stream via the live input ID, the `requireSignedURLs` and `allowedOrigins` options in the live input recording settings are used." `PUT /live_inputs/{uid}` re-sends the same settings, including `requireSignedURLs`, so a disable never makes a private input public.
- **Signing keys and tokens.** [Secure your Stream](https://developers.cloudflare.com/stream/viewing-videos/securing-your-stream/), "Option 3":
  - Create a key with `POST /stream/keys`. It returns `id`, `pem` and `jwk`, both base64 encoded.
  - A token is an RS256 JWT with header `{ alg: 'RS256', kid }` and payload `{ sub: <video or input uid>, kid, exp }`, signed with RSASSA-PKCS1-v1_5/SHA-256 and base64url-encoded.
  - `exp` can't be more than 24 h ahead. The signer refuses anything longer; we use 4 h.
  - The token replaces the uid in the URL: `https://customer-<CODE>.cloudflarestream.com/<TOKEN>/manifest/video.m3u8`. Self-signed tokens are "not a rate-limited operation" (no API call per viewer).
- **Get and update a live input.** `GET` and `PUT /live_inputs/{uid}`. `{ enabled: false }` rejects connections and ends active broadcasts.
- **Playback URL.** `https://customer-<CODE>.cloudflarestream.com/<INPUT_ID|VIDEO_ID|TOKEN>/manifest/video.m3u8`.
- **Stream webhook.** `Webhook-Signature: time=<unix>,sig1=<hex>` carries `HMAC-SHA256(secret, "<time>.<raw body>")` as hex. We reject requests outside ±300 s and compare in constant time.
- **Live input events.** These come through Cloudflare **Notifications** (`data.event_type` = `live_input.connected|disconnected|errored`, `data.input_id`, and the error in `data.live_input_errored.error.code`). They carry the configured secret verbatim in `cf-webhook-auth` and are not HMAC-signed.

Supabase Realtime, checked against supabase.com/docs on 2026-12-14 ([Broadcast](https://supabase.com/docs/guides/realtime/broadcast), [Authorization](https://supabase.com/docs/guides/realtime/authorization)):
- The signature is `realtime.send(payload, event, topic, private)`. Private broadcasts reach private channels only.
- Joining is authorised by SELECT on `realtime.messages`, using `realtime.topic()`. Sending is authorised by INSERT.
- Realtime checks a join by inserting a probe as admin and reading it back as the user ([source](https://github.com/supabase/realtime/blob/main/lib/realtime/tenants/authorization.ex)). The tests mimic this.

## Racquet sports (badminton v1)

Migration `20261216090000_streaming_racquet_sports.sql`: a stream links to exactly one of `match_id` (cricket) or `sport_scoring_match_id` (racquet sports). New functions: `app_private.can_stream_sport_match` (public wrapper for signed-in users), `app_private.can_view_sport_match_stream` (read policy branch; guests only for PUBLIC streams of PUBLIC published competitions), `public.get_stream_billing_owner_for_sport` (service_role only; competition owner, or the creator of a friendly). FOLLOWERS is refused for racquet rows by a check constraint. `stream-create` accepts `sport`; only sports in `STREAMING_SPORTS` (`_shared/streaming/constants.mjs`, mirrors the contract) may go live, others get `SPORT_NOT_AVAILABLE`.

**Deploy order:** apply the migration first, then redeploy all seven `stream-*` functions, then ship flag-on app builds.

## Not confirmed / known limitations

- **Signed tokens for live inputs.** The docs describe `sub` as the video uid and say that live input playback uses the input's `requireSignedURLs`. They don't show a token with `sub` = live input uid. We sign the input uid for `kind: 'live'` and the recording uid for `replay`. Check this in Phase 0 with a real non-public stream. If Cloudflare wants the active video uid instead, `stream-playback` would need to look it up (`GET /live_inputs/{uid}/videos`, once per stream, cacheable).
- **Streams created before stage 1** don't have `requireSignedURLs` on their inputs. Their plain URLs still play for anyone who has them, until they end.
- **Real Realtime server not tested.** Triggers, payloads and policies were verified on PGlite with a stub `realtime` schema only.
- **Guests and the score feed.** The feed mirrors today's table RLS. Guests (anon) may read `match_events` and `match_snapshots` of **any PUBLIC match**, whatever the tournament's visibility or `guest_viewing`, as long as the hosted project grants anon SELECT on those tables. Supabase's default grants do. The feed therefore follows the same rule. It is wider than the `match_streams` guest rule. Tightening it means changing the match tables' RLS first.
- **Usage is rounded up** to whole minutes in `get_stream_usage`. The sweep compares the exact value: used > allowance + 5.
- **Non-public matches in live lists.** When broadcast is enabled, list membership changes for non-public matches appear after the next list reload. A match already shown still gets updates through its own topic.
- **Sweep timing.** Streams past their allowance are ended up to about a minute after they pass allowance + grace. The other sweep timings are unchanged.
- **Live input event authentication.** Notifications only send a shared secret (`cf-webhook-auth`), not an HMAC. We accept both schemes, each with its own secret, and reject Notifications whose unsigned `ts` is more than 15 min old.
- **`liveInput` in the Stream webhook body** is not in the documented example payload. If it's missing, replays need polling `GET /live_inputs/{uid}/videos`. Check this in Phase 0.
- **No maximum duration on live inputs.** We enforce 6 h ourselves: credentials, a `connected` event after 6 h, and the sweep.
- **Sweep needs pg_cron**, pg_net and both Vault secrets. Without them, abandoned or over-allowance streams are not ended server-side.
- **Recording split by reconnect.** A gap longer than 60 s starts a new recording. `replay_url` and `kind: 'replay'` use the latest one.
- **A fatal `errored` maps to RECONNECTING**, so it shows as "Reconnecting" for up to 3 min before the sweep ends it. Events are applied in arrival order.
- **Credentials are long-lived.** The stream key stays valid until the input is disabled. Key rotation is a follow-up.
- **Realtime `postgres_changes` with column grants** (`subscribeToMatch`) hasn't been verified against a live project.
- **Recording retention** (30 days) still needs product confirmation.

## YouTube delivery (PUBLIC streams)

Requirements: `docs/streaming/youtube-streaming-requirements.md` (Y1, Y2). Research: `docs/streaming/youtube-research-platform.md`.

### What's included

- Migration `20261217090000_youtube_streaming.sql`:
  - `match_streams` gets `provider` `CLOUDFLARE`/`YOUTUBE`. YouTube rows must be `PUBLIC`.
  - Client-readable columns: `provider`, `youtube_video_id`, `youtube_channel_kind`, `youtube_channel_title`, `youtube_embeddable`, `youtube_latency`, `burned_in_score`.
  - Server-only columns: `youtube_stream_id`, `youtube_connection_id`, `youtube_made_for_kids`.
  - Server-only tables:
    - `app_private.youtube_connections`: encrypted refresh token, readiness, refresh throttle.
    - `app_private.youtube_oauth_states`: hashed one-time state, 10 min.
    - `app_private.youtube_pending_connections`: a connection waiting for `complete`, with a hashed nonce, 10 min.
    - `app_private.youtube_blocked_channels`: blocked channels and their account. Survives disconnect.
  - A trigger enforces the fallback cap atomically: at most 8 active SportStage streams, serialised by an advisory lock. Going over raises SQLSTATE `YTCAP`.
  - Service-role RPCs `youtube_*`. `public.get_my_youtube_connection()` returns the caller's own connection (no tokens), or null.
  - `request_stream_sweep()` also wakes up every minute while a YouTube stream is active.
- Functions:
  - `youtube-connect` (signed in): `{ action: 'start'|'status'|'refresh'|'disconnect'|'complete', returnTo?: 'native'|'web', nonce? }`.
  - `youtube-oauth-callback` (Google redirect target, `verify_jwt = false`).
  - `stream-create`, `stream-credentials`, `stream-end`, `stream-admin-end` and `stream-sweep` handle YouTube rows. `stream-webhook` stays Cloudflare-only. `stream-playback` refuses YouTube rows.
- Shared code: `supabase/functions/_shared/youtube/` (OAuth, API client, AES-GCM, readiness check, channel choice).

### Google Cloud setup (after go-ahead)

1. Create a Google Cloud project and enable **YouTube Data API v3**.
2. Set up the **OAuth consent screen**:
   - User type External, publishing status **Testing** first. Testing allows at most 100 test users, and their tokens expire after 7 days.
   - Add only the scope `https://www.googleapis.com/auth/youtube.force-ssl`.
   - Add the homepage and privacy policy on the verified domain.
   - Submit for verification before leaving Testing. Verification takes weeks.
3. Create an **OAuth client ID** of type **Web application**. Do not use the Android or iOS client types.
   - Authorised redirect URI, exactly: `https://<project-ref>.supabase.co/functions/v1/youtube-oauth-callback` (or the custom API domain).
   - No trailing slash and no wildcards.
4. Prepare the **SportStage fallback channel**: a verified channel with live streaming enabled (wait 24 h after enabling) and advanced features, so it can embed.

### Secrets (Edge Function secrets only)

| Secret | Purpose |
|---|---|
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` | The Web application OAuth client. |
| `YOUTUBE_REDIRECT_URI` | The exact redirect URI registered above (https). |
| `YOUTUBE_TOKEN_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts refresh tokens (AES-256-GCM, account id as additional data). Rotating it makes stored connections unreadable, so organisers must reconnect. |
| `YOUTUBE_ENABLED` | Server switch: `true` turns YouTube on. When off, nobody can connect or create YouTube streams (`YOUTUBE_UNAVAILABLE`). Status, disconnect and ending existing streams still work. |
| `YOUTUBE_FALLBACK_REFRESH_TOKEN` | Refresh token of the SportStage channel. |
| `YOUTUBE_FALLBACK_ENABLED` | `true` lets stream-create use the SportStage channel (at most 8 active streams). |
| `YOUTUBE_WEB_RETURN_URL` (optional) | Web page the callback returns to. Default `https://sportstageapp.expo.app/account`. The callback adds `?youtube=<status>`. |

If any of the first four secrets is missing, YouTube is off and nothing crashes.

### Minting the fallback refresh token (once)

1. Sign in to the SportStage channel's Google account in a private browser window.
2. Open the [OAuth 2.0 Playground](https://developers.google.com/oauthplayground).
3. Under settings, tick *Use your own OAuth credentials* and enter the client id and secret.
4. Add `https://developers.google.com/oauthplayground` as an extra authorised redirect URI on the client while you do this. Remove it afterwards.
5. Authorise the scope `https://www.googleapis.com/auth/youtube.force-ssl`, then exchange the code. Copy the **refresh token** into `YOUTUBE_FALLBACK_REFRESH_TOKEN`. Never paste it anywhere else.
6. In Testing status this token dies after 7 days. Publish or verify the app before relying on it.

### Deploy order (after go-ahead)

1. Apply the migration.
2. Set the secrets, with `YOUTUBE_ENABLED` unset.
3. Deploy `youtube-connect`, `youtube-oauth-callback` and the updated `stream-*` functions. Add `[functions.youtube-*]` entries with `verify_jwt = false` to `config.toml`; both functions check their own callers.
4. Release the app builds.
5. Set `YOUTUBE_ENABLED=true`.

### Behaviour

- **Connecting (login-CSRF guard)**:
  1. `start` returns `{ url, expiresAt }`, a Google consent URL.
  2. The callback exchanges the code, runs the readiness check and stores the connection as **pending** for the account that started the flow. It then redirects:
     - native: `sportstage://youtube-connected?status=<status>&nonce=<nonce>`
     - web: `<YOUTUBE_WEB_RETURN_URL>?youtube=<status>&nonce=<nonce>`

     A nonce comes with `connected`, `embed_not_ready`, `not_live_enabled`, `blocked` and `check_failed`. `cancelled`, `missing_scope`, `no_channel` and `error` come without one.
  3. The app calls `complete` with that nonce while signed in. It must be the same account, and the nonce must be unused and under 10 minutes old. The connection is then activated, replacing any earlier one, and the response is the `YouTubeConnection` with `serviceAvailable` and `fallbackAvailable`.
  4. Otherwise the answer is `INVALID_REQUEST`, and the pending connection is deleted and its token revoked.

  A pending connection is never used for streaming or shown by `status`.
- **Refresh throttle**: at most one readiness check a minute and 20 per UTC day per connection. Otherwise `RATE_LIMITED` (HTTP 429).
- **Blocked record**: when a connection is found blocked, its channel and account are recorded. The record survives disconnect. The fallback is refused (`YOUTUBE_UNAVAILABLE`) for that account, and for any account connected to that channel, until a later readiness check on the channel succeeds.

- **Channel choice** (`stream-create`, provider `YOUTUBE`):
  - Uses the billing owner's connection if it is CONNECTED and live ready, embed ready and not blocked.
  - **Blocked** (stored, or `livePermissionBlocked` / `insufficientLivePermissions` during creation) is refused with `YOUTUBE_UNAVAILABLE` and never falls back.
  - In every other case, the SportStage channel is used if it is enabled and fewer than 8 SportStage streams are active. Otherwise the request is refused with `YOUTUBE_UNAVAILABLE` (HTTP 409).
  - If the organiser channel fails with `invalidEmbedSetting`, `liveStreamingNotEnabled` or a dead token, stream-create retries once on the SportStage channel.
- **Broadcast settings**:
  - Public, `selfDeclaredMadeForKids` from the request, embed on, DVR on, record from start.
  - Auto start on, auto stop off, monitor stream off, latency `low` by default.
  - One-off RTMP stream (`isReusable=false`, variable resolution and frame rate).
  - Title is `<Team A> vs <Team B> · <tournament> · SportStage` for cricket, and `<Sport> match · <competition> · SportStage` for racquet sports (sides are players, so no names).
- **Ending**:
  - `transition(complete)`. A broadcast that never went live is deleted instead.
  - `replay_url` becomes `https://www.youtube.com/watch?v=<id>`, except for deleted broadcasts.
  - If the organiser has disconnected, the row is still ended.
- **Sweep**:
  - Calls `liveBroadcasts.list` once per channel (up to 50 ids per call).
  - `live` sets LIVE and `started_at`, which drives the minutes allowance.
  - `complete` sets ENDED with reason USER and the replay URL.
  - `revoked` or a broadcast that is gone sets ENDED with reason PROVIDER.
  - A stream not live after 15 min is expired, and its broadcast is deleted.
- **Quota**: every call logs `youtube.quota { call, units }`. Tokens, keys and response bodies are never logged.

### Not confirmed (needs real Google accounts)

- Which call fails, and with which reason, on a channel that is not live-enabled or not embed-eligible. The readiness check assumes `liveBroadcasts.insert` reports it.
- Whether the Web client accepts PKCE (`code_challenge`). If Google rejects it, drop the challenge; the state plus client secret is still standard.
- Whether `transition(complete)` on a never-live broadcast returns `invalidTransition`.
- Whether `revoke` with a refresh token ends the grant immediately.
- The 30-day re-authorisation check (Developer Policies III.E.4(b)) and the monthly keep-alive refresh are not implemented yet.
