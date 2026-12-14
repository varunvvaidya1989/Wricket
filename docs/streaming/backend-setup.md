# Live video backend setup

Backend for [lightweight live streaming](../lightweight-live-streaming-plan.md): the `match_streams` table and the `stream-*` Edge Functions, using Cloudflare Stream. Everything stays dark until the app is built with `EXPO_PUBLIC_ENABLE_LIVE_VIDEO=true`.

**Nothing here has been applied to a hosted project.** Each release step below needs the product owner's go-ahead.

## What's included

| Piece | Path |
|---|---|
| Migration | `supabase/migrations/20261214100000_match_streams.sql` |
| Functions | `supabase/functions/stream-create`, `stream-credentials`, `stream-end`, `stream-webhook`, `stream-sweep` (`index.mjs` wiring, `handler.mjs` pure logic, `handler.d.mts` types) |
| Shared code | `supabase/functions/_shared/streaming/`: Cloudflare adapter, webhook auth, store, HTTP helpers, runtime wiring |
| Tests | `lib/streaming/match-streams-migration.test.ts` (PGlite), `supabase/functions/**/*.test.ts` |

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

**Writes.** Clients can't write: there are no insert, update or delete policies or grants. Only the service role writes, through the Edge Functions. Clients can select only the contract columns. `provider_input_id`, `created_by`, `recording_id` and `updated_at` are not granted.

**Other rules.**
- A partial unique index allows only one active (CREATED, LIVE or RECONNECTING) stream per match.
- The table is added to the `supabase_realtime` publication for `streamApi.subscribeToMatch`.
- `anon` gets EXECUTE on `app_private.can_view_match_stream` only. It does **not** get USAGE on `app_private`. Postgres binds a policy's function when the policy is created, so guest reads work without it. A test asserts both.
- A trigger sets `updated_at` on every update and `status_changed_at` whenever `status` changes. The sweep measures RECONNECTING time from `status_changed_at`.

## Function behaviour

| Function | Behaviour |
|---|---|
| `stream-create` | Auth, then permission, then match must exist and not be COMPLETED/ABANDONED. Returns the active stream unchanged if there is one. **Visibility can't be changed on an active stream**: the requested visibility is ignored and the response shows the stream's real visibility, so the app should display that. To change it, end the stream and create a new one. Otherwise it inserts the row first, so the unique index settles races, then creates the Cloudflare live input. If Cloudflare fails, the row is marked FAILED so the match can retry. If a concurrent request attached its input first, the extra input is deleted. The response never contains ingest details. |
| `stream-credentials` | Auth, then permission, then the stream must be active and under the 6 h limit. Fetches `rtmps.url` and `rtmps.streamKey` from Cloudflare and returns them with `Cache-Control: no-store` and `expiresAt` = now + 5 min. Nothing is logged or stored. |
| `stream-end` | Auth, then permission, then disables the live input and sets ENDED with `ended_at`. Calling it on an ENDED or FAILED stream returns the stream unchanged. If Cloudflare can't be reached, the stream stays active and the caller should retry. |
| `stream-webhook` | No user auth. Handles two kinds of Cloudflare request (see below). `connected` sets LIVE. `disconnected` and `errored` set RECONNECTING (from LIVE only), so a publisher that keeps sending recovers on the next `connected`; the sweep ends it if it never does. Unknown inputs and events get 200 and are ignored. Ended streams are never revived. |
| `stream-sweep` | Server-side expiry, called by pg_cron every minute. Authenticated only by `Authorization: Bearer <STREAM_SWEEP_SECRET>` (at least 32 characters, compared in constant time). Ends active streams that are RECONNECTING for more than 3 min (60 s grace plus 2 min margin), CREATED and never connected for 15 min, or past 6 h. For each one it re-reads the row, disables the Cloudflare input, then sets ENDED. If Cloudflare can't be reached it leaves the row for the next run. Handles up to 25 rows per run. Running it twice is harmless. |

Errors use the contract shape `{ error, code }`:

| HTTP status | Code |
|---|---|
| 400 (also 405 wrong method, 413 body too large) | `INVALID_REQUEST` |
| 401 | `UNAUTHENTICATED` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND` |
| 409 | `ALREADY_ENDED` |
| 503 (missing configuration, backend failure) and 502 (Cloudflare failure) | `PROVIDER_UNAVAILABLE` |

Error messages and logs never include provider responses, tokens or keys.

`verify_jwt = false` for all four functions in `config.toml`. The user functions check the caller themselves, with `auth.getUser(token)` and the permission RPC under the caller's JWT. This also works with asymmetric JWT signing keys, which the gateway check does not support.

## Secrets (Edge Function secrets only, never `EXPO_PUBLIC_`)

| Secret | Used by | Where it comes from |
|---|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | all | Cloudflare dashboard |
| `CLOUDFLARE_STREAM_API_TOKEN` | all | Account API token with **Stream: Edit** permission only |
| `CLOUDFLARE_STREAM_CUSTOMER_CODE` | all | The `<CODE>` in `customer-<CODE>.cloudflarestream.com` (Stream dashboard). A `customer-` prefix is stripped. |
| `CLOUDFLARE_STREAM_WEBHOOK_SECRET` | stream-webhook | `secret` returned when registering the Stream webhook (below) |
| `CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET` | stream-webhook | A random value you choose and enter on the Notifications webhook destination |
| `STREAM_SWEEP_SECRET` | stream-sweep | A random value of at least 32 characters, e.g. `openssl rand -hex 32`. Also stored in Vault as `stream_sweep_secret` (below). |

Supabase supplies `SUPABASE_URL` itself, plus either `SUPABASE_SECRET_KEYS`/`SUPABASE_PUBLISHABLE_KEYS` or `SUPABASE_SERVICE_ROLE_KEY`/`SUPABASE_ANON_KEY`.

If any secret is missing, the functions return `503 PROVIDER_UNAVAILABLE`. They don't crash.

## Enabling (after go-ahead)

1. Apply the migration: `supabase db push` against the target project.
2. Set the secrets: `supabase secrets set CLOUDFLARE_ACCOUNT_ID=... ...`.
3. Deploy: `supabase functions deploy stream-create stream-credentials stream-end stream-webhook stream-sweep`.
4. Schedule the sweep:
   1. Enable the `pg_cron` and `pg_net` extensions (Dashboard → Database → Extensions).
   2. Store the sweep URL and secret in Vault. Use the same secret value as `STREAM_SWEEP_SECRET`:
      ```sql
      select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/stream-sweep', 'stream_sweep_url');
      select vault.create_secret('<STREAM_SWEEP_SECRET>', 'stream_sweep_secret');
      ```
   3. If the extensions were already enabled when the migration ran, it has already created the `sportstage-stream-sweep` job. Otherwise create it:
      ```sql
      select cron.schedule('sportstage-stream-sweep', '* * * * *', 'select app_private.request_stream_sweep()');
      ```
   4. Check it with `select jobname, schedule, active from cron.job where jobname = 'sportstage-stream-sweep';`.

   `app_private.request_stream_sweep()` makes an HTTP call only when some active stream may be due, and only when both Vault secrets exist. With no streams, or before the Vault secrets are set, each run is a cheap query and nothing else. To check that calls succeed, look at `net._http_response` and the function logs.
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
7. Build the app with `EXPO_PUBLIC_ENABLE_LIVE_VIDEO=true` for the pilot.

## Cloudflare API details used

These were checked against developers.cloudflare.com on 2026-12-14:

- **Create a live input.** `POST /accounts/{account}/stream/live_inputs` with `recording: { mode: 'automatic', timeoutSeconds }`, `preferLowLatency: true` (LL-HLS, beta, needs automatic recording), `deleteRecordingAfterDays` (minimum 30) and `meta`. The response includes `uid` and `rtmps.{url, streamKey}`.
- **Get and update a live input.** `GET` and `PUT /live_inputs/{uid}`. `{ enabled: false }` rejects connections and ends active broadcasts.
- **Playback URL.** `https://customer-<CODE>.cloudflarestream.com/<INPUT_ID|VIDEO_ID>/manifest/video.m3u8`. An input id always plays the active broadcast.
- **Stream webhook.** Registered with `PUT /stream/webhook`. The `Webhook-Signature: time=<unix>,sig1=<hex>` header carries `HMAC-SHA256(secret, "<time>.<raw body>")` as hex. We reject requests outside ±300 s and compare in constant time.
- **Live input events.** These come through Cloudflare **Notifications**, not the Stream webhook, with `data.event_type` set to `live_input.connected`, `live_input.disconnected` or `live_input.errored`, plus `data.input_id`. Generic Notification webhooks send the configured secret verbatim in `cf-webhook-auth`. They are **not HMAC-signed**.

## Not confirmed / known limitations

- **Live input event authentication.** The agent brief asked for every webhook to be verified with `Webhook-Signature`. Cloudflare's docs say live input events come through Notifications, which only send a shared secret (`cf-webhook-auth`). We therefore accept both schemes, each with its own secret. For Notifications, we reject deliveries whose unsigned `ts` is more than 15 min old.
- **`liveInput` in the Stream webhook body.** The video object in the API reference has a `liveInput` field, but the webhook example payload doesn't show it. Recordings are matched only through that field. If it turns out to be missing, replays would need polling `GET /live_inputs/{uid}/videos` after `stream-end`. Check this in Phase 0 with a real stream.
- **No maximum duration on live inputs.** `maxDurationSeconds` exists only for video uploads. We enforce `STREAM_LIMITS.maxDurationMinutes` (6 h) ourselves: `stream-credentials` refuses after 6 h, a `connected` event after 6 h disables the input, and `stream-sweep` ends any stream past 6 h within about a minute.
- **Sweep timing.** The sweep ends a stream up to about a minute after it becomes due. Between its re-read and the disable call there is a sub-second window in which a phone that has just reconnected could be cut off. The phone then sees the stream ended.
- **Sweep needs pg_cron.** Without pg_cron, pg_net and both Vault secrets, abandoned streams are not ended server-side.
- **Recording split by reconnect.** If the phone is away longer than `recording.timeoutSeconds` (60 s, the reconnect grace), Cloudflare starts a new recording. `replay_url` shows the latest ready recording only.
- **`errored` maps to RECONNECTING**, not FAILED. A real fatal error therefore shows as "Reconnecting" for up to 3 minutes before the sweep ends it.
- **Event ordering.** Events are applied in arrival order. Out-of-order `disconnected`/`connected` pairs could briefly show the wrong state until the next event.
- **Non-public playback isn't signed yet.** RLS hides the playback URL from people outside the audience, but anyone who has the URL can watch. Signed URLs for TOURNAMENT and FOLLOWERS streams (plan §7, `requireSignedURLs`) are a follow-up.
- **Credentials are long-lived.** `expiresAt` is advisory: the Cloudflare stream key stays valid until the input is disabled or its keys are rotated. Rotating keys (`POST /live_inputs/{uid}/rotate_keys`) on suspicion or after the match is a follow-up.
- **Not yet built.** The per-organiser minutes budget (`MINUTES_BUDGET_EXCEEDED`) and YouTube simulcast (later phase).
- **Realtime with column grants.** Supabase Realtime filters `postgres_changes` columns by the subscriber's column privileges. This hasn't been verified against a live project.
- **Recording retention.** The 30-day `deleteRecordingAfterDays` comes from plan §9 and still needs product confirmation.
