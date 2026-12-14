# SportStage Lightweight Live Streaming Plan

Status: proposal, no code implemented
Prepared: 2026-12-14
Scope: stream a match from one phone; watch it inside SportStage and, optionally, on YouTube
Relationship to existing docs: a lighter, faster path that comes before [`youtube-live-broadcasting-blueprint.md`](youtube-live-broadcasting-blueprint.md). That blueprint stays the reference for the later "full broadcast" phase (Google sign-in, burned-in overlay, native compositor).

## 1. Summary

**Goal:** anyone running a match (scorer, organiser or a volunteer with a phone) can tap **Go live**, point the phone at the ground, and:

- SportStage users watch the video inside the match page, with the live SportStage scoreboard drawn on top, and
- if the organiser wants, the same stream also appears on their YouTube channel.

**What makes it lightweight:**

1. **The phone uploads once.** It sends one stream to a video hub (Cloudflare Stream). The hub sends it to SportStage viewers and copies it on to YouTube. The phone never uploads twice, which matters on 4G at local grounds.
2. **No burned-in graphics in V1.** SportStage viewers already receive the score in real time, so the app draws the scoreboard over the video on the viewer's phone, reusing the new broadcast graphics (`components/wricket/broadcast/BroadcastGraphics.tsx`). This removes the hardest native work: a GPU compositor on the streaming phone.
3. **No Google sign-in in V1.** YouTube is reached by pasting a YouTube stream key once. There's no OAuth, API quota or Google verification project to run.
4. **A ready-made native publisher.** We start from an existing Expo/React Native RTMP module (wrapping RootEncoder on Android and HaishinKit on iOS) instead of writing our own first.

**Estimated effort:** about 8–10 weeks for one mobile engineer with native experience plus one full-stack engineer, phased so that SportStage-only streaming can ship after about 5 weeks.

## 2. Options considered

| Option | How it works | Pros | Cons | Verdict |
|---|---|---|---|---|
| **A. Direct to YouTube** | Phone → YouTube. The app embeds the YouTube player. | Video costs us nothing; YouTube handles everything. | Every stream needs a YouTube channel with live enabled (verified channel, first activation can take 24h). No YouTube = no stream. YouTube branding and ads inside our app. | Keep as a later cost-saving mode, not the default. |
| **B. Video hub (recommended)** | Phone → Cloudflare Stream → SportStage viewers (HLS) and → YouTube (simulcast). | One upload, two audiences. Works with no YouTube account. We control the player, latency and score overlay. Automatic recording for replays. | We pay for minutes watched. Low-latency HLS is in beta at Cloudflare. | **Recommended.** |
| **C. WebRTC (sub-second)** | Phone → WebRTC (WHIP) → viewers (WHEP). | Under 0.5 s latency. | Cloudflare does not simulcast WebRTC inputs to YouTube. Heavier on battery and network. More complex player. | Not for V1. Revisit for "umpire camera" or interactive use cases. |

**Why Cloudflare Stream over Mux:** both work, and pricing must be confirmed at sign-up (see §10).
- **Cloudflare:** most sources say ingest and encoding are free and you pay per minute delivered and stored, at any resolution. It supports RTMPS and SRT ingest, simulcast to any RTMPS destination including YouTube, automatic recording, and low-latency HLS (beta).
- **Mux:** charges per live encoding minute plus about $0.02 per minute per simulcast target, but includes 100,000 free delivered minutes a month, and needs a paid plan for live.

Keep the provider behind one small server-side adapter so switching is a contained change.

## 3. Architecture

```text
 STREAMING PHONE                         VIDEO HUB (Cloudflare Stream)            VIEWERS
 ───────────────                         ─────────────────────────────            ───────
 camera + mic                            Live Input (one per match)
   │  H.264 + AAC, 720p30 / 480p30         │
   │  adaptive bitrate                     ├──► HLS / LL-HLS ─────────────────► SportStage app
   └──RTMPS (single upload)──────────────► │                                     expo-video player
                                           │                                     + score overlay drawn
                                           │                                       on the viewer's phone
                                           ├──► Simulcast output (RTMPS) ──────► YouTube channel
                                           │                                     (organiser's stream key)
                                           └──► Recording ─────────────────────► Replay on match page

 CONTROL PLANE (Supabase)
 ────────────────────────
 Edge Functions: create stream, issue ingest credentials, add YouTube output, end stream,
                 receive Cloudflare webhooks (connected / disconnected / recording ready)
 Postgres:       match_streams, stream_destinations (YouTube keys encrypted in Vault)
 Realtime:       stream status → viewers (existing match channels); score stays on the
                 existing scoring pipeline, unchanged
```

**Principles**
- **Scoring is untouched.** The stream never changes the score; the overlay reads the same realtime data the live page already uses.
- **Secrets stay on the server.**
  - Cloudflare API tokens and YouTube stream keys live only in Supabase (Vault-encrypted).
  - The streaming phone gets a one-time RTMPS URL and key from an Edge Function, keeps them in memory only, and never logs them. This matches the blueprint's rule.
- **One live stream per match** in V1. Several cameras is a later feature.

## 4. Streaming phone (publisher)

**Library choice (Phase 0 decides):** evaluate, in order:
1. [`react-native-nitro-rtmp-publisher`](https://www.npmjs.com/package/react-native-nitro-rtmp-publisher) — New Architecture, Expo-compatible, HaishinKit/RootEncoder.
2. [`expo-live-stream`](https://github.com/tugayoktayokay/expo-live-stream) — Expo Module on the same native engines.
3. Fallback: our own thin local Expo module, per blueprint §7.2.

[`@api.video/react-native-livestream`](https://www.npmjs.com/package/@api.video/react-native-livestream) looks stale and predates the New Architecture (the app runs `newArchEnabled: true`, RN 0.81), so it's last resort.

**Requirements:** a development build is needed, not Expo Go. The project already uses EAS development builds.

**Quality profiles** (fixed resolution, bitrate adapts within bounds; 2-second keyframes as YouTube and LL-HLS want):

| Profile | Video | Bitrate | Audio | When |
|---|---|---:|---|---|
| Standard (default) | 1280×720, 30 fps | 2.5 Mbps (1.5–3.5 adaptive) | AAC 128 kbps | Good 4G / Wi-Fi |
| Data saver | 854×480, 30 fps | 1.2 Mbps (0.7–1.6) | AAC 96 kbps | Weak upload, or the pre-live test fails Standard |
| Emergency | 640×360, 25 fps | 0.6 Mbps | AAC 64 kbps | Repeated drops; switching needs a quick reconnect |

**Device handling**
- **Screen and orientation:** landscape lock, keep screen awake, optional "dim screen" mode to save battery.
- **Android:** a foreground service keeps the stream alive if the screen locks.
- **iOS:** streaming stops in the background (platform limit). Warn the user before they leave the app.
- **Reconnects:** automatic reconnect with backoff. If the network drops for under 60 seconds, viewers see "Reconnecting…" rather than "Stream ended" (Cloudflare keeps the live input open).
- **Heat:** monitor device temperature and step the bitrate down before the OS throttles.

## 5. Watching (SportStage viewers)

**Player:** add `expo-video` (HLS, picture-in-picture, fullscreen, background audio). Place it at the top of the existing live match pages:
- cricket: `app/wricket/match/[id]/live.tsx`, above `SpectatorMatchHeader`;
- racquet sports: `SportCloudMatchFeedScreen`.

**Score overlay on the video**
- A compact score bug in a corner of the video: team, runs/wickets, overs and the current over orbs. Built from the existing broadcast components.
- In fullscreen, the bug stays; the full scoreboard and panels remain below the video in portrait.
- **Spoiler guard:** realtime scores arrive before the video (HLS is a few seconds behind). Hold score updates by the measured video delay so a wicket doesn't appear on the overlay before the viewer sees it.
  - Measure the delay from the stream's timestamps (`EXT-X-PROGRAM-DATE-TIME` if the provider sends it), otherwise use a fixed delay calibrated in Phase 0.
  - The panels below the video can stay instant, labelled "Live data".

**Discoverability**
- A **"▶ Live video"** badge on match cards (Wricket Now, SportStage home "Happening now", tournament fixtures).
- Optional push to followers when a stream they follow starts (Phase 3).

**Viewer controls**
- Data saver: auto, or "audio + score only" — a cheap mode for poor networks.
- "Watch on YouTube" link when simulcast is on.
- Report stream.

**After the match:** the recording appears as **Replay** on the match page.

**Latency targets** (to confirm in Phase 0): LL-HLS a few seconds glass-to-glass; standard HLS fallback about 10–20 s.

## 6. YouTube (optional destination)

**V1: stream key, no Google sign-in.** In **Stream destinations**, an organiser pastes their YouTube **stream key** once.
- The key is saved encrypted in Supabase Vault and is never sent back to any phone.
- When a match goes live with YouTube switched on, the backend adds a Cloudflare **simulcast output** to `rtmps://a.rtmp.youtube.com/live2/<key>`.

**Up-front checks we show the organiser**
- The YouTube channel must be **verified**, with no live-streaming restrictions in the last 90 days.
- Enabling live streaming for the first time can take **up to 24 hours**. Set this up before match day.
- Because the hub, not YouTube's mobile app, sends the video, the 50-subscriber rule for YouTube *mobile-app* streaming shouldn't apply. Confirm on a fresh channel in Phase 0.

**What the YouTube audience sees in V1:** the raw camera feed (no score graphics), with title and description set by the organiser, and a link to the live SportStage scorecard. We should say this plainly in the UI.

**Later (Phase 4, from the blueprint):** Google sign-in to create YouTube broadcasts automatically (title, privacy, thumbnail), and **burned-in score graphics** for YouTube via the native compositor.

## 7. Backend design (Supabase)

**Tables (new migration)**

```text
match_streams
  id uuid pk, match_id uuid, sport text, created_by uuid
  provider text ('CLOUDFLARE'), provider_input_id text
  playback_url text                    -- HLS manifest; signed if visibility is restricted
  status text  ('CREATED' | 'LIVE' | 'RECONNECTING' | 'ENDED' | 'FAILED')
  visibility text ('PUBLIC' | 'TOURNAMENT' | 'FOLLOWERS')
  youtube_destination_id uuid null, youtube_output_id text null
  recording_id text null, started_at, ended_at, created_at

stream_destinations
  id uuid pk, owner_id uuid, kind ('YOUTUBE_KEY'), label text
  secret_id uuid                       -- Supabase Vault reference; key never stored in plain text
  last_verified_at, created_at
```

- **Row-level security:**
  - Viewers can read `match_streams` rows whose visibility allows them (same rules as the match).
  - Only the match's scorer, organiser or co-organiser can create or end a stream.
  - Only owners can see their destinations, and only labels, never keys.

**Edge Functions**

| Function | Who | Does |
|---|---|---|
| `stream-create` | Scorer or organiser of the match | Creates the Cloudflare live input (recording on, low latency on) and the `match_streams` row. Idempotent per match. |
| `stream-credentials` | Same | Returns a one-time RTMPS URL and key to the streaming phone. |
| `stream-youtube` | Same | Turns the YouTube simulcast output on or off for that stream. |
| `stream-end` | Same, or an organiser | Disables the input and marks the stream ended. |
| `stream-webhook` | Cloudflare (signed) | Handles connected / disconnected / recording ready, updates status, and broadcasts it on the match's realtime channel. |

**Abuse and cost controls**
- Max stream length (e.g. 6 h) and one active stream per match.
- A per-organiser monthly minutes budget, with a warning at 80%.
- Signed playback URLs for non-public streams.
- An admin or organiser "kill stream" action.

## 8. Streamer UX

**Entry points**
- **Go live** in the scorer's Controls sheet.
- **Stream this match** on the match page, for organisers and co-organisers.

**Flow**
1. **Destinations:** SportStage (always on); YouTube (toggle, then pick a saved key or add one).
2. **Who can watch:** Public, Tournament members, or Followers.
3. **Pre-live check:**
   - camera and mic permission;
   - a 5-second upload test that recommends a quality profile;
   - battery above 30% (or a charging reminder);
   - "Use a second phone for scoring" tip.
4. **Preview, then Go live.**
5. **Live screen:**
   - camera fills the screen, with LIVE timer, connection health (green / amber / red), viewer count (SportStage viewers only in V1);
   - mute, flip camera, zoom, and the score bug as a preview of what viewers see;
   - **End stream** (asks to confirm).
6. **Ended:** duration, peak viewers, "Replay will be ready in a few minutes", and a share link.

**One person, one phone** (Phase 3): a compact scoring strip (0, 1, 2, 3, 4, 6, Wicket, Extras) floating over the camera, calling the same scoring actions as the full scoring screen. V1 recommends two phones: one streams, one scores.

## 9. Privacy, safety and policy

- **Consent:** grassroots matches often include minors. Default new streams to **Tournament members** visibility, not Public, and require the organiser to confirm they have permission to stream participants. This also supports compliance with India's DPDP Act. Get a legal review before launch.
- **Reporting and removal:** viewers can report; organisers and admins can end a stream and delete its recording.
- **Recording retention:** e.g. 30 days by default, longer on a paid organiser tier (a revenue lever).
- **YouTube:**
  - copyrighted music played at the ground can get the YouTube copy muted or taken down, so warn streamers;
  - YouTube's rules apply only to the YouTube copy.
- **Store review:** add camera and microphone usage text, and the Android foreground-service type for camera and microphone. The streaming feature also needs the Google Play foreground-service declaration.

## 10. Cost model (indicative, verify before launch)

Current published rates conflict across sources, and the official pricing pages must be checked at sign-up. Indicative Cloudflare Stream figures:
- about $1 per 1,000 minutes delivered;
- about $5 per 1,000 minutes stored per month;
- ingest usually quoted as free (one source lists about $0.75 per 1,000 input minutes).

Sources disagree on whether simulcast to YouTube is billed as delivery (≈ $0.001/min) or about $0.02 per minute per target.

**Example:** a 2-hour match watched by 150 people for 45 minutes each on average.

| Item | Minutes | Approx. cost |
|---|---:|---:|
| Viewer delivery | 6,750 | ≈ $6.75 |
| Recording (stored for a month) | 120 | ≈ $0.60 |
| YouTube simulcast | 120 | ≈ $0.12 to $2.40 depending on billing |
| **Total per match** | | **≈ $7.50–$10** |

**Cost levers**
- Cap SportStage quality at 720p.
- "Audio + score only" mode.
- Shorter recording retention.
- For very large audiences, **Option A mode**: send the organiser's YouTube viewers to the YouTube player instead of our HLS, so YouTube pays for delivery.

## 11. Phases

| Phase | Length | Ships | Exit criteria |
|---|---|---|---|
| **0. Spike** | 1–2 weeks | Nothing user-facing | Publisher library chosen. RTMPS to Cloudflare stable for 60 min at 720p on a low-end and a mid-range Android and a recent iPhone. Simulcast reaches a fresh test YouTube channel. Viewer latency and spoiler-guard delay measured on Jio and Airtel 4G at an outdoor ground. Battery and heat figures recorded. Pricing confirmed in writing. |
| **1. SportStage streaming (cricket)** | 3–4 weeks | Go live from a phone; watch in-app with score overlay; replays; feature-flagged to pilot tournaments | ≥ 95% of streams start on first try; < 2% rebuffering; no scoring regressions (full test suite); crash-free ≥ 99.5% on streaming sessions. |
| **2. YouTube simulcast** | ~2 weeks | Stream destinations; YouTube toggle; "Watch on YouTube" link | Simulcast works on 3 real organiser channels; keys never leave the server (security review). |
| **3. All sports + polish** | 2–3 weeks | Racquet sports; one-phone scoring strip; picture-in-picture; "Live video" badges; follower push | Each sport's overlay verified; pilot feedback addressed. |
| **4. Full broadcast (later)** | per blueprint | Google sign-in, auto-created YouTube broadcasts, burned-in YouTube graphics, highlights | As defined in `youtube-live-broadcasting-blueprint.md`. |

## 12. Repository changes (expected)

- `package.json`: add `expo-video`, `expo-keep-awake`, `expo-screen-orientation`, and the chosen publisher module. Add config-plugin entries in `app.config.ts` for camera and mic permissions and the Android foreground service.
- `supabase/migrations/…_match_streams.sql`: tables, RLS, Vault usage.
- `supabase/functions/stream-*`: the five Edge Functions in §7, with a provider adapter in `supabase/functions/_shared/streaming/`.
- `lib/streaming/` (new): stream API client, state machine (`CREATED → LIVE ⇄ RECONNECTING → ENDED`), quality-profile selection, spoiler-guard delay buffer. Unit tests beside each file.
- `components/streaming/` (new): `StreamPlayer` (expo-video + score bug), `GoLiveSheet`, `LiveProductionScreen`, `StreamHealthPill`.
- `app/wricket/match/[id]/stream.tsx` (new): the streamer's live screen. Equivalent racquet-sport route in Phase 3.
- Changes to existing files:
  - `app/wricket/match/[id]/live.tsx` and `SportCloudMatchFeedScreen`: player at the top.
  - `MatchControls`: **Go live** entry.
  - Match cards: **Live video** badge.
- `lib/sports/platform/featureFlags.ts`: `liveVideo` flag for staged rollout.

## 13. Risks

| Risk | Mitigation |
|---|---|
| Weak or patchy upload at grounds | Pre-live upload test, data-saver and emergency profiles, adaptive bitrate, fast reconnect, "audio + score only" fallback for viewers. |
| Cloudflare low-latency HLS is beta | Standard HLS fallback (higher latency); the spoiler guard adapts to whichever is in use. |
| Simulcast pricing ambiguity | Confirm with Cloudflare in Phase 0; Mux remains a ready alternative behind the adapter. |
| Third-party publisher library goes unmaintained | Pin versions; the blueprint's own-module path is the documented fallback; both candidates wrap the same RootEncoder/HaishinKit engines. |
| iOS stops streaming in the background | Clear warning, keep-awake, and a "Return to SportStage to keep streaming" notification. |
| Phone overheating or battery drain | Thermal monitoring with automatic bitrate step-down, dim-screen mode, charging prompt; publish tested device guidance. |
| Leaked stream keys | Keys only in Vault; one-time ingest credentials; never logged; rotate on suspicion. |
| Streaming minors / unwanted publicity | Non-public default, organiser consent confirmation, reporting and fast removal. |
| Viral-stream cost spike | Per-organiser minute budgets, signed URLs, quality caps, YouTube-player mode for big audiences. |

## 14. Decisions needed

1. **Provider:** Cloudflare Stream (recommended) or Mux. Who holds the account and billing?
2. **Who pays:** free for all, free up to a monthly minute allowance, or a paid organiser feature?
3. **Default visibility:** Tournament members (recommended) or Public?
4. **Burned-in score on YouTube:** acceptable to ship YouTube without graphics first (recommended), or required for launch? Requiring it pulls in the blueprint's native compositor and adds several weeks.
5. **Minimum devices:** lowest Android tier and iOS version we promise to support for streaming.

## Sources

- Cloudflare Stream — [start a live stream](https://developers.cloudflare.com/stream/stream-live/start-stream-live/), [WebRTC (WHIP/WHEP)](https://developers.cloudflare.com/stream/webrtc/), [live inputs API](https://developers.cloudflare.com/api/go/resources/stream/subresources/live_inputs/), [changelog](https://developers.cloudflare.com/stream/changelog/), [product page](https://www.cloudflare.com/products/stream/)
- Pricing (secondary, conflicting; verify officially) — [Mux pricing](https://www.mux.com/pricing), [Live video costs in 2026 (DEV)](https://dev.to/octave_nkurunziza_afb0512/live-video-costs-in-2026-mux-cloudflare-ivs-hubfly-space-2hgm), [Cloudflare Stream pricing breakdown](https://blog.blazingcdn.com/en-us/cloudflare-streaming-pricing-2025-breakdown-live-vod), [Cloudflare per-minute vs per-GB](https://www.zerobuffer.io/blogs/cloudflare-stream-pricing), [spec reading Cloudflare's page, Sept 2026](https://github.com/schmug/endless-memory/pull/44)
- YouTube — [create a live stream with an encoder](https://support.google.com/youtube/answer/2907883), [get started with live streaming](https://support.google.com/youtube/answer/2474026), [live stream on mobile (50-subscriber rule)](https://support.google.com/youtube/answer/9228390)
- Publisher libraries — [react-native-nitro-rtmp-publisher](https://www.npmjs.com/package/react-native-nitro-rtmp-publisher), [expo-live-stream](https://github.com/tugayoktayokay/expo-live-stream), [@api.video/react-native-livestream](https://www.npmjs.com/package/@api.video/react-native-livestream), [Mux: live streaming with React Native](https://www.mux.com/blog/live-streaming-with-react-native)
