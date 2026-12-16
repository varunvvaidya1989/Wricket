# YouTube live streaming: requirements (phase 1 and phase 2)

Date: 2026-12-15. Owner: streaming lead. Research: [platform](youtube-research-platform.md), [score overlay](youtube-research-overlay.md). Supersedes the August [blueprint](../youtube-live-broadcasting-blueprint.md) where they differ.

## Product decisions (product owner, 2026-12-15)

1. PUBLIC streams go to **YouTube**: the organiser's **own connected channel**; otherwise the **SportStage fallback channel**. The phone streams RTMPS straight to YouTube.
2. **Cloudflare stays**: members-only (TOURNAMENT) streams, friendlies and emergency fallback. No Cloudflare code is removed.
3. Organiser channel can stream but **cannot embed yet** → use the SportStage channel, and tell the organiser how to enable YouTube advanced features.
4. **Never** fall back when YouTube has **blocked** the organiser's live streaming (`livePermissionBlocked`, strikes): YouTube treats it as circumvention. Refuse with `YOUTUBE_UNAVAILABLE`.
5. **Phase 2: score drawn into the video** on the phone, Android first. **Team/side names only**, never player names (`BURNED_IN_SCORE_NAMES`).
6. Pilot is free. Everything behind `isLiveVideoEnabled()` plus a new server switch; flag off = app exactly as today.

## Contract (lead, done)

`lib/streaming/contract.ts`: `StreamProvider`, `YouTubeChannelKind`, `YouTubeStreamInfo`, `YouTubeLatency`, `YOUTUBE_SPOILER_DELAY_MS`, `YouTubeConnection`, `MatchStream.provider/youtube/burnedInScore`, `CreateStreamRequest.provider/madeForKids/latency/burnedInScore`, `STREAM_FUNCTIONS.youtubeConnect/youtubeCallback`, error `YOUTUBE_UNAVAILABLE`, `BURNED_IN_SCORE_NAMES`.
`lib/streaming/streamApi.ts`: maps `provider, youtube_video_id, youtube_channel_kind, youtube_channel_title, youtube_embeddable, youtube_latency, burned_in_score` (the migration must add exactly these readable columns). Shared dependency `react-native-webview` installed.

## Phase 1

### Y1 Database (new migration `20261217090000_youtube_streaming.sql`)

- `match_streams`: `provider text not null default 'CLOUDFLARE' check in ('CLOUDFLARE','YOUTUBE')`, `youtube_video_id`, `youtube_stream_id` (server-only), `youtube_channel_kind` check, `youtube_channel_title`, `youtube_embeddable boolean`, `youtube_latency` check, `burned_in_score boolean not null default false`, `youtube_connection_id` (server-only FK). Check: `provider = 'YOUTUBE'` ⇒ `visibility = 'PUBLIC'`. Grant select on the client columns listed above to `anon, authenticated` (never `youtube_stream_id` or tokens).
- `app_private.youtube_connections`: one per account: `account_id`, Google `channel_id`, `channel_title`, encrypted refresh token (ciphertext + iv, AES-GCM in the Edge Function with secret `YOUTUBE_TOKEN_KEY`; database never sees plaintext), granted scopes, `live_ready`, `embed_ready`, `live_blocked`, `status`, timestamps. No client access; a definer RPC `public.get_my_youtube_connection()` returns the `YouTubeConnection` shape (no tokens) to the signed-in user.
- `app_private.youtube_oauth_states`: one-time `state` (random, hashed), account, PKCE verifier if used, created/expiry (10 min), consumed flag.
- Fallback channel config is **not** a table row: its refresh token is a secret (`YOUTUBE_FALLBACK_REFRESH_TOKEN`), switchable off with secret/setting `YOUTUBE_FALLBACK_ENABLED`. Concurrency cap: at most 8 live/created fallback streams at once (YouTube limit 10, keep headroom); enforce in stream-create with a count.
- Disconnect / account deletion deletes the connection row (YouTube data deleted within 7 days per policy; immediately here).
- PGlite tests: column grants (anon cannot read server-only columns), YouTube ⇒ PUBLIC check, connections table unreadable by clients, RPC returns only own connection, old cricket/badminton rows default to CLOUDFLARE and behave as before.

### Y2 Edge Functions

- `youtube-connect` (signed in): `start` → creates state, returns Google consent URL (scope `https://www.googleapis.com/auth/youtube.force-ssl` only, `access_type=offline`, `prompt=consent`, `include_granted_scopes=true`); `status` → `YouTubeConnection`; `refresh` → re-runs the readiness check; `disconnect` → revokes the token at Google and deletes the row.
- `youtube-oauth-callback` (public HTTPS, verify_jwt off): validates and consumes `state`, exchanges the code (client secret from `YOUTUBE_CLIENT_ID/SECRET`, redirect URI from `YOUTUBE_REDIRECT_URI`), checks granted scopes, reads the channel (`channels.list mine=true`), encrypts and stores the refresh token, runs the **readiness check**, then redirects to the app deep link `sportstage://youtube-connected?status=…` (web: `/account?youtube=…`). Never put tokens in URLs or logs.
- Readiness check: create a throwaway unlisted test broadcast, embed enabled, then delete it. Classify: success → live+embed ready; `invalidEmbedSetting` → live ready, not embed ready; `liveStreamingNotEnabled` → not live ready; `livePermissionBlocked`/other permission errors → `live_blocked`.
- `stream-create` with `provider: 'YOUTUBE'`: requires PUBLIC (else `INVALID_REQUEST`) and `madeForKids` boolean. Channel choice: billing owner's (organiser's) connection if `live_ready && embed_ready && !live_blocked`; if `live_blocked` → `YOUTUBE_UNAVAILABLE` (no fallback); otherwise the fallback if enabled and under the cap, else `YOUTUBE_UNAVAILABLE` with a clear message. Then `liveBroadcasts.insert` (public, `selfDeclaredMadeForKids`, `enableEmbed: true`, `latencyPreference` default low, `enableAutoStart: true`, `enableAutoStop: false`, DVR on, record from start), `liveStreams.insert` (rtmp, variable resolution), `bind`, then the row with the YouTube fields. If the API insert fails because of embed settings on the organiser channel, retry once on the fallback. All existing checks (permission, finished match, one active, moderation, allowance, rate limit) apply unchanged. Title: `<Team A> vs <Team B> · <competition> · SportStage` (team names only); description links to SportStage. Cricket and badminton both.
- `stream-credentials` for YouTube rows: returns the YouTube RTMPS ingestion address and stream key (`liveStreams.list` with `cdn`), same response shape and same authorisation; keys never logged or stored client-side beyond today's rules.
- `stream-end` / `stream-admin-end` / sweep for YouTube rows: `liveBroadcasts.transition` to `complete` (ignore "already complete"), mark ENDED with the usual reason. Sweep also ends YouTube streams idle > 15 min after creation without going live, and uses `liveBroadcasts.list` status in batches (quota: ≤ 1 call per active broadcast per minute). Webhook is Cloudflare-only.
- Shared `_shared/youtube/` module: token refresh (cache access tokens in memory only), API client with typed errors, AES-GCM helpers. Quota: log units per call kind (no secrets) for ops.
- Tests for every branch with a fake YouTube API; cricket/badminton Cloudflare requests unchanged.

### Y3 Viewer

- `YouTubePlayer` component (`components/streaming/YouTubePlayer.tsx`): web → `<iframe>` (IFrame API, `playsinline`, origin set); native → `react-native-webview` with HTML loading the IFrame API and `baseUrl` set to our https origin (avoids error 153); muted autoplay allowed; reports ready/playing/paused/ended/error. Minimum 200×200, 16:9. Never draw anything over the player (YouTube policy).
- `StreamPlayer`: when `stream.provider === 'YOUTUBE'`: embeddable → `YouTubePlayer`; not embeddable or player error → "Watch on YouTube" card (opens `watchUrl`). Score bar is **below** the player (not over it), spoiler-guarded with `YOUTUBE_SPOILER_DELAY_MS[latency]` unless `burnedInScore`, in which case no separate score bar on the video area and panels below stay guarded with the same fixed delay. Report sheet unchanged. Required attribution: "Video by YouTube" link to YouTube Terms and Google Privacy Policy near the player.
- Live badges and watch entry points unchanged (they read `match_streams`).

### Y4 Publisher and settings

- **Connect YouTube** card (account/organiser settings; ask the lead for the exact screen): status from `get_my_youtube_connection`, Connect (opens consent URL with `expo-web-browser` `openAuthSessionAsync`, never an embedded WebView), Refresh check, Disconnect; explains live-ready/embed-ready states and how to enable YouTube advanced features; links to YouTube Terms and Google Privacy Policy; express consent wording before connecting.
- Deep link `sportstage://youtube-connected` handled (route) → refresh status.
- Go live: when the chosen audience is PUBLIC, a **"Stream to YouTube"** choice (default on when available) showing which channel ("Your channel: Club TV" / "SportStage channel"), **made-for-kids** question (required; plain-language help), latency (Low default, Ultra-low option), consent text says the video is public on YouTube and stays there. TOURNAMENT/friendly → Cloudflare as today. YouTube refusals show the server message.
- Encoder for YouTube: RTMPS, keyframe 2 s for YouTube (YouTube max 4 s; Cloudflare keeps 4 s), constant bitrate; profiles reuse `QUALITY_PROFILES` with YouTube minimum 3 Mbps for 720p (raise STANDARD target for YouTube only, keep DATA_SAVER/EMERGENCY as fallbacks).

### Security and quota additions (review and test findings, 2026-12-16)

- **Connect is two-step (login CSRF fix):** the callback stores the connection as **pending** for the account that started the flow and returns a one-time nonce (`status=…&nonce=…`). The app calls `youtube-connect { action: 'complete', nonce }`; only the same signed-in account can activate it. Another account, expiry or reuse → `INVALID_REQUEST` and the grant is revoked. Pending connections are never used.
- **Blocked channels are remembered** (`app_private.youtube_blocked_channels`) after disconnect and refuse the fallback until a later check shows the channel can stream.
- **"Check again" is throttled:** one per 60 s, 20 per UTC day per connection (`RATE_LIMITED`).
- **Fallback cap of 8** is enforced by a database trigger under an advisory lock (`YTCAP` → `YOUTUBE_UNAVAILABLE`, busy).
- The sweep's YouTube reconcile is isolated so Cloudflare ending always runs; Google error reasons are allowlisted; a failed save after provisioning deletes the broadcast.
- `YouTubeConnection.serviceAvailable` / `fallbackAvailable` come only from the `youtube-connect` function (not the RPC); the app offers YouTube only when `serviceAvailable` is true.

## Phase 2: score drawn into the video

- Fork `react-native-nitro-rtmp-publisher@1.0.4` into the repo as a local package (`packages/rtmp-publisher`, `file:` dependency, nitrogen regenerated), MIT notice kept. The fork's `package.json` declares **no dev or peer dependencies**: for a `file:` link npm otherwise installs another `react-native` inside the fork and Metro bundles it (this broke the first EAS build).
- Native API: `setOverlay({ path, x, y, width, height })` (percent of frame) and `clearOverlay()`. Android: `ImageObjectFilterRender` via `addFilter` (beauty filter changed to `addFilter`), keep our own bitmap copy, main-thread-safe updates, re-attach after every `startPreview`. iOS: `ImageScreenObject` on `mixer.screen`, offscreen mode switched before going live, GPU renderer, `screen.size` updated on profile change. **Android first**; iOS behind a platform check until device-tested.
- JS: hidden off-screen burn-in versions of `StreamScoreBug` / `RacquetScoreBug` using **team/side names only**, captured with `react-native-view-shot` to a temp file on each score change (debounced), passed via `setOverlay`. Streaming phone hides its own React bar when burn-in is on. `CreateStreamRequest.burnedInScore = true` when active, so viewers hide their bar.
- Device test plan: heat (60 min), frame drops at 720p30/60, orientation, camera switch, profile change, backgrounding (bar freezes), YouTube replay shows the bar.

## Tests, review, release

- Tester: fake-YouTube end-to-end for create/credentials/end/sweep incl. fallback rules (blocked never falls back, embed-not-ready → fallback, cap), OAuth state replay/expiry, token never in responses/logs, grants matrix, Cloudflare regression, player choice logic, spoiler delay per latency, burn-in names contain no player names.
- Reviewer: security (OAuth, token encryption, redirect handling, deep links, secrets), policy (YouTube ToS obligations), correctness.
- Release (product-owner go-ahead): Google Cloud project + OAuth client + consent screen (Testing mode first: ≤100 test users, tokens expire after 7 days), SportStage fallback channel with live enabled, secrets, migration then functions then builds. Google verification before leaving test mode.

## Out of scope

YouTube for TOURNAMENT audiences; organiser choice of channel per tournament; chat; sponsor graphics; iOS burn-in before device tests; quota audit (until usage approaches 10,000 units/day).
