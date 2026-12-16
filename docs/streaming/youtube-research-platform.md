# YouTube Live as a SportStage platform: research notes

Status: research only. Nothing here has been implemented. Prepared 2026-12-15.
Scope: organisers connect their own YouTube channel (Google OAuth, server keeps the refresh token). The server creates a live broadcast and stream key for each match. The phone streams RTMPS directly to YouTube, and SportStage embeds the YouTube player. When an organiser has no live-enabled channel, a SportStage-owned fallback channel is used. Streams are public only.
Related docs: `docs/youtube-live-broadcasting-blueprint.md` (the older, detailed blueprint), `docs/lightweight-live-streaming-plan.md`, `docs/streaming/scaling-plan.md`, `lib/streaming/contract.ts`.

Labels used in this doc: **[confirmed]** means an official page says it and the link is given. **[unconfirmed]** means the point comes from secondary sources, from inference, or could not be found in official docs.

---

## 1. OAuth

### 1.1 Scopes
- `liveBroadcasts.insert` and `liveBroadcasts.transition` accept **either** `https://www.googleapis.com/auth/youtube` or `https://www.googleapis.com/auth/youtube.force-ssl` **[confirmed]**. Sources: [insert](https://developers.google.com/youtube/v3/live/docs/liveBroadcasts/insert), [transition](https://developers.google.com/youtube/v3/live/docs/liveBroadcasts/transition). The same pair applies to bind, delete and liveStreams.* **[confirmed]** in the per-method pages linked from [liveBroadcasts](https://developers.google.com/youtube/v3/live/docs/liveBroadcasts) and [liveStreams](https://developers.google.com/youtube/v3/live/docs/liveStreams).
- How the scopes appear on the consent screen ([scope list](https://developers.google.com/identity/protocols/oauth2/scopes)):
  - `youtube` = "Manage your YouTube account"
  - `youtube.force-ssl` = "See, edit, and permanently delete your YouTube videos, ratings, comments and captions"
  - `youtube.readonly` = "View your YouTube account"
- **Recommendation:** request `youtube.force-ssl` alone, plus `openid email` if we want to show which Google account is connected. There is no narrower scope for live; `youtube.readonly` cannot create broadcasts. Don't also request `youtube` or `youtube.upload`. Requesting redundant scopes makes verification harder (Google asks you to justify why a narrower scope won't do: [sensitive-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification)). Choosing between `force-ssl` and `youtube` is a judgement call: `force-ssl` is the scope YouTube's own samples tend to use, and its consent text says "delete", which may worry organisers.
- **Classification:** YouTube Data API user scopes are **sensitive, not restricted**. **[unconfirmed]** Google's scope table does not print the label, and the classification only shows in Cloud Console when you add the scope ([verification overview](https://support.google.com/cloud/answer/13463073)). Third-party guides and Google's sensitive-scope page (which uses "delete a YouTube video" as its example of a sensitive action) agree. Because the scopes are not restricted, **no annual CASA security assessment** is needed; that applies to restricted scopes only ([requirements](https://support.google.com/cloud/answer/13464321)).

### 1.2 Verification process and timeline
- Sensitive scopes need Google OAuth app verification before general users can grant them **[confirmed]** ([overview](https://support.google.com/cloud/answer/13463073)). Requirements **[confirmed]** ([requirements](https://support.google.com/cloud/answer/13464321), [sensitive-scope guide](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification)):
  - a public homepage on a domain verified in Search Console, which "can not be only a login page"
  - a privacy policy on the same domain, linked from the consent screen, that discloses how Google user data is accessed, used, stored and shared
  - a written justification for each scope
  - a demo video (an unlisted YouTube video is fine) showing the full OAuth flow, the exact scopes, and the feature each scope enables
  - compliance with the Google API Services User Data Policy
  - brand verification (automated, usually "a few minutes")
- Timeline: Google says sensitive-scope verification "can take up to 10 days" **[confirmed]** ([source](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification)). In practice, rounds of questions from Trust & Safety often push this to several weeks **[unconfirmed]**. Allow 3 to 6 weeks in the launch plan. Adding a new scope later means another review.

### 1.3 Unverified apps, Testing status and test users
- **Testing** publishing status:
  - only listed test users can authorise, up to **100 test users** **[confirmed]** ([publishing status](https://support.google.com/cloud/answer/15549945))
  - "Authorizations by a test user will expire seven days from the time of consent", and **the refresh token dies after 7 days** unless the only scopes are `openid`/`email`/`profile` **[confirmed]** ([publishing status](https://support.google.com/cloud/answer/15549945), [OAuth2 overview](https://developers.google.com/identity/protocols/oauth2))
  - Consequence: internal betas in Testing status need a reconnect every week. Use it only for the developer and QA team.
- **In production but unverified**:
  - users see the "unverified app" warning screen
  - the app is capped at **100 new users in total** for the project's lifetime, and the cap cannot be reset
  - Source **[confirmed]**: [unverified apps](https://support.google.com/cloud/answer/7454865)
  - This is not viable for organisers. Verify before the public launch.

### 1.4 Refresh tokens: lifetime and revocation
- A refresh token has no fixed expiry, but it stops working when **[confirmed]** ([OAuth2 overview](https://developers.google.com/identity/protocols/oauth2)):
  - the user revokes access
  - it goes **6 months unused**
  - the user granted time-based access and it expired
  - a Workspace admin restricts the service, or admin session-length controls apply
  - the per-account limit is hit: **100 refresh tokens per Google Account per client ID**, and the oldest is silently invalidated
  - (the password-change rule applies to Gmail scopes only, so not to us)
- Implications for us:
  - store one refresh token per (organiser, channel)
  - treat `invalid_grant` as "disconnected": mark the connection broken and ask the organiser to reconnect
  - a light keep-alive refresh every few months avoids the 6-month idle expiry. Policy III.E.4(b) also expects a check every 30 days that we are still authorised ([Developer Policies](https://developers.google.com/youtube/terms/developer-policies)), so a monthly token refresh covers both.
- Revocation:
  - Call `POST https://oauth2.googleapis.com/revoke` with the token **[confirmed]** ([web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server)).
  - If the user disconnects inside SportStage, Developer Policies III.D.2.3(a) require us to revoke programmatically "right away" and delete their data within 7 days.
  - If the user revokes through Google's security page, we must delete their data within 30 days **[confirmed]** ([Developer Policies](https://developers.google.com/youtube/terms/developer-policies)).
  - The privacy policy must tell users they can revoke through Google's security settings page (III.A.2(h)).

### 1.5 Recommended flow: mobile and web, exchange on the server (Supabase Edge Functions)
- Use **one "Web application" OAuth client**. Its redirect URI is an HTTPS Edge Function endpoint on our own verified domain, for example `https://api.<domain>/functions/v1/youtube-oauth-callback`. The client secret lives only in Edge Function secrets. Redirect URIs must match exactly (scheme, case, trailing slash), be HTTPS, and have no wildcards **[confirmed]** ([web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server)).
- Steps:
  1. The app (logged in with Supabase) calls `youtube-oauth-start`. That function creates a single-use `state` (random value bound to the Supabase user id, about a 10-minute TTL, stored in the database) and a PKCE verifier and challenge, then returns the Google authorize URL with these parameters:
     - `access_type=offline`
     - `prompt=consent` (so a refresh token is always returned)
     - `include_granted_scopes=true`
     - `code_challenge_method=S256`
  2. The app opens the URL in the **system browser or auth session**: `expo-web-browser` `openAuthSessionAsync` on native, a normal redirect on web. Embedded WebViews are blocked with `disallowed_useragent` **[confirmed]** ([native-app guide](https://developers.google.com/identity/protocols/oauth2/native-app)).
  3. Google redirects to the Edge Function callback. The function:
     - checks `state`
     - exchanges the code using the secret and the PKCE verifier
     - **checks the granted `scope`**, because users can untick scopes (granular consent) **[confirmed]** ([web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server))
     - calls `channels.list?mine=true` (1 unit)
     - encrypts the refresh token and stores it
     - then 302-redirects to an app deep link, for example `sportstage://youtube/connected?result=ok`, or the web route. Tokens never go in the URL.
- Why not the native Android/iOS client types: custom URI schemes are no longer supported, loopback redirects are deprecated for mobile **[confirmed]** ([native-app guide](https://developers.google.com/identity/protocols/oauth2/native-app)), and native clients would put the code exchange on the device.
- Alternative: `@react-native-google-signin` with `offlineAccess` and a `webClientId` returns a `serverAuthCode` for the Edge Function to exchange. This gives a smoother native UX, but it is a second code path to maintain alongside the web flow. **[unconfirmed]** that this fits Expo SDK 54 without config work.
- PKCE in the web-server flow: Google's OAuth overview says to always use PKCE when requesting authorisation codes ([native-app guide](https://developers.google.com/identity/protocols/oauth2/native-app)). The part of the web-server page we could read did not show the `code_challenge` parameter, so **[unconfirmed]** for confidential web clients, though it is widely used. If Google rejects it, state plus the client secret is still standard.
- Don't reuse Supabase Auth's Google provider for this. Its `provider_refresh_token` is handed to the client and not refreshed by Supabase. Keep the YouTube connection separate from login. (This is a design judgement.)

## 2. Live Streaming API flow

### 2.1 Resources and fields
- `liveBroadcasts.insert` with parts `snippet,status,contentDetails` ([insert](https://developers.google.com/youtube/v3/live/docs/liveBroadcasts/insert), [resource](https://developers.google.com/youtube/v3/live/docs/liveBroadcasts)), all **[confirmed]**:
  - Required fields: `snippet.title` (1 to 100 characters), `snippet.scheduledStartTime` (must not be in the past or far in the future), `status.privacyStatus` (`public`/`unlisted`/`private`).
  - `status.selfDeclaredMadeForKids` can be set **only on insert**.
  - Defaults: `enableEmbed`, `enableDvr` and `recordFromStart` default to `true`. `enableAutoStart` and `enableAutoStop` default to `false`.
  - `enableAutoStop` stops the broadcast about 1 minute after ingest stops.
  - Setting `recordFromStart=false` needs a permission the channel may lack (error `disableRecordingNotAllowed`).
  - With `enableDvr=false`, the recording can take up to a day to become available.
  - `latencyPreference`: `normal` | `low` | `ultraLow`. It cannot be changed once testing or live. `ultraLow` cannot be combined with captions, a nonzero `broadcastStreamDelayMs`, or a resolution above 1080p. `low` cannot have a stream delay. Don't send the deprecated `enableLowLatency` with `ultraLow`.
  - `monitorStream.enableMonitorStream` defaults to `true`, which **forces** a `testing` state before `live`. Set it to `false` to transition straight to `live`.
- `liveStreams.insert` ([resource](https://developers.google.com/youtube/v3/live/docs/liveStreams)), all **[confirmed]**:
  - `cdn.ingestionType` is `rtmp` (which covers RTMPS), `dash` or `hls`.
  - `cdn.resolution` and `cdn.frameRate` can be `variable`, but only together. `60fps` needs 720p or higher.
  - Output: `ingestionInfo.streamName` (the stream key), `ingestionAddress`, and `rtmpsIngestionAddress` / `rtmpsBackupIngestionAddress`.
  - `isReusable` defaults to `true`. When `false`, the stream binds to one broadcast only, may be auto-deleted after it, and is hidden from `list(mine)`.
  - `status.streamStatus` is `ready`/`active`/`inactive`. `healthStatus.status` is `good`/`ok`/`bad`/`noData`.

### 2.2 Lifecycle
1. Insert the broadcast, then insert the stream.
2. `liveBroadcasts.bind(id, streamId)`. A broadcast binds to exactly one stream, and a reusable stream can serve many broadcasts **[confirmed]** ([getting started](https://developers.google.com/youtube/v3/live/getting-started)).
3. The phone pushes to `rtmpsIngestionAddress + "/" + streamName`. Poll `liveStreams.list(id, part=status)` until `streamStatus=active`.
4. Either:
   - (a) `transition(broadcastStatus=live)`, which requires an active stream, otherwise `errorStreamInactive`; or
   - (b) set `enableAutoStart=true` so YouTube goes live when ingest arrives.
   Lifecycle states are `created → ready → (testStarting → testing) → liveStarting → live → complete` (`revoked` also exists). A broadcast stuck in `*Starting` should be deleted and recreated **[confirmed]** ([getting started](https://developers.google.com/youtube/v3/live/getting-started)).
5. End with `transition(complete)`, or rely on `enableAutoStop`. `complete` is final; the broadcast cannot go live again.
6. `liveBroadcasts.delete` works only in some states (`liveBroadcastDeletionNotAllowed`) **[confirmed]**. Delete broadcasts that never went live, so they don't pile up as scheduled broadcasts and trigger `userBroadcastsExceedLimit`. Keep completed ones; that is the VOD.

### 2.3 Concurrency limits
- **10 active streams per channel and 3 active streams per stream key, applied together** **[confirmed]** ([Get started with live streaming](https://support.google.com/youtube/answer/2474026)).
- In the API this shows as `concurrentBroadcastsExceedLimit` / `sharedIngestionBroadcastsExceedLimit` on transition, and `userBroadcastsExceedLimit` (too many live plus scheduled) on insert **[confirmed]** ([errors](https://developers.google.com/youtube/v3/live/docs/errors)). The numeric scheduled-broadcast cap is **[unconfirmed]**.
- There is also an undocumented **daily limit on creating live streams** ("try again in 24 hours") **[confirmed exists, number unknown]** ([live restrictions](https://support.google.com/youtube/answer/2853834)). Feature eligibility shows "Live streaming on a computer" with a *limited* daily limit at phone verification and a *higher* one at advanced verification **[confirmed]** ([feature eligibility](https://support.google.com/youtube/answer/9890437)).
- **This caps the fallback channel at 10 simultaneous matches.** It needs to be fully verified (advanced features), and we likely need a pool of fallback channels, or Cloudflare as the overflow.

### 2.4 Errors and checking readiness
- Errors to map **[confirmed]** ([errors](https://developers.google.com/youtube/v3/live/docs/errors)):
  - `liveStreamingNotEnabled` (403): live streaming is not enabled on the channel
  - `livePermissionBlocked` (403): temporarily blocked, for example after a strike
  - `insufficientLivePermissions` (403)
  - `invalidEmbedSetting` (400): the channel is not eligible to embed live
  - `invalidLatencyPreferenceOptions` (400)
  - `userBroadcastsExceedLimit` (403)
  - `userRequestsExceedRateLimit` (403)
  - `invalidScheduledStartTime` (400)
  - `errorStreamInactive`, `invalidTransition`, `redundantTransition` (transition)
  - `liveBroadcastBindingNotAllowed` (bind)
- **No documented API field tells us whether a channel is live-enabled** **[unconfirmed absence]**. The channel resource has no "live enabled" flag that we could find. Practical probe at connect time and before each match:
  1. insert a `liveStreams` resource with `isReusable=false` (1 unit), or
  2. insert a private broadcast scheduled a few minutes ahead with `enableEmbed=true`, then delete it right away.
  Then map the result: `liveStreamingNotEnabled` / `livePermissionBlocked` mean "not ready, use fallback", and `invalidEmbedSetting` means "can stream but can't embed". Cache the result for a short time. The exact moment YouTube rejects `enableEmbed=true` (insert or update) should be tested on a real non-eligible channel **[unconfirmed]**.

### 2.5 Quota
- Every liveBroadcasts and liveStreams method costs **1 unit**: list, insert, update, bind, transition, delete and insertCuepoint. `channels.list` and `videos.list` also cost 1. `liveChatMessages.list` costs 5 and insert costs 20 **[confirmed]** ([quota table](https://developers.google.com/youtube/v3/determine_quota_cost), last updated 2026-12-03).
  - Older material, including some third-party guides, quotes 50 units for live writes. Plan with the current table but keep a margin.
- Default quota is **10,000 units per day** per Cloud project, shared across all organisers, plus separate buckets of 100/day for `search.list` and `videos.insert` **[confirmed]** ([getting started](https://developers.google.com/youtube/v3/getting-started)). Reset time is not stated on that page. Pacific midnight is commonly cited **[unconfirmed]**.
- Budget per match is about 6 to 10 units for setup and teardown. The cost is **status polling**: 1 `liveStreams.list` every 10 seconds for 3 hours is about 1,080 units per match.
  - Poll only while waiting for `active` and while live (for example every 15 to 30 seconds), batch ids, since `list` accepts comma-separated ids, and prefer phone-side RTMP connect events.
  - With batching, 10,000 units covers dozens of concurrent matches.
- Extra quota requires a **YouTube API compliance audit** (Audit and Quota Extension Form). There is no stated timeline ("as soon as possible"). YouTube also runs periodic audits and requires notice on change of control **[confirmed]** ([quota and compliance audits](https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits)). Policy III.H lets YouTube audit and require test accounts **[confirmed]** ([Developer Policies](https://developers.google.com/youtube/terms/developer-policies)).

## 3. Channel requirements
- To live stream, a channel needs to be **verified**, have **no live-streaming restrictions in the past 90 days**, and the streamer must be **16 or older** **[confirmed]** ([Get started with live streaming](https://support.google.com/youtube/answer/2474026)). "Verified" means phone verification, which unlocks intermediate features, including "Live streaming on a computer" **[confirmed]** ([feature eligibility](https://support.google.com/youtube/answer/9890437), [verification](https://support.google.com/youtube/answer/9891124)).
- **24-hour wait** before the first stream: stated on the mobile page ("you may have to wait 24 hours") **[confirmed]** ([mobile live](https://support.google.com/youtube/answer/9228390)). The general page we fetched does not say it, but it is widely reported for all methods **[unconfirmed for encoder/API]**. Tell organisers to enable live streaming at least 24 hours before their first match.
- **Subscriber minimums:**
  - Streaming *from the YouTube mobile app's camera* needs at least **50 subscribers**. Under 1,000 subscribers, viewers may be limited and archives default to private **[confirmed]** ([mobile live](https://support.google.com/youtube/answer/9228390)).
  - Our flow pushes RTMPS from our own app to an API-created stream key, which is **encoder streaming**. We found **no subscriber minimum** for it; the official pages simply list none **[unconfirmed absence]**. Verify with a fresh 0-subscriber, phone-verified test channel before launch.
- **Embedding live streams is an Advanced feature** **[confirmed]** ([feature eligibility](https://support.google.com/youtube/answer/9890437)). Advanced features need phone verification **plus** sufficient channel history **or** ID/video verification. The live resource notes that `enableEmbed` needs eligibility **[confirmed]** ([resource](https://developers.google.com/youtube/v3/live/docs/liveBroadcasts)).
  - Consequence: many new organiser channels **can stream but cannot embed**. The organiser onboarding checklist should link to Studio → Settings → Channel → Feature eligibility. When a channel is not eligible, either show a "Watch on YouTube" link card (allowed) or use the fallback channel.
- **Strikes:**
  - a Community Guidelines strike blocks live streaming for **14 days** **[confirmed]** ([Get started](https://support.google.com/youtube/answer/2474026))
  - copyright strikes, Community Guidelines strikes and repeated minor-safety violations can disable live temporarily or permanently **[confirmed]** ([live restrictions](https://support.google.com/youtube/answer/2853834))
  - a restricted user is prohibited from using **another channel** to stream, which counts as circumvention **[confirmed]** ([Get started](https://support.google.com/youtube/answer/2474026)). **If an organiser's channel is blocked, routing that organiser to the SportStage fallback channel may count as circumvention and endanger our channel. Don't auto-fallback on `livePermissionBlocked`; fall back only on `liveStreamingNotEnabled` or not-connected.**

## 4. Embedding

### 4.1 Web
- Use the IFrame Player API with `enablejsapi=1`, `origin=<our origin>` and `playsinline=1`.
- `onError` codes **[confirmed]** ([IFrame API](https://developers.google.com/youtube/iframe_api_reference)):
  - `2` invalid parameter
  - `5` HTML5 error
  - `100` not found or private (also what we see when a broadcast is removed)
  - `101`/`150` embedding not allowed
  - `153` missing Referer or client identity
- `onStateChange` values: -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued. `onAutoplayBlocked` fires when the browser blocks autoplay.
- Autoplay: browsers allow muted autoplay. Unmuted autoplay without a gesture is blocked (standard browser policy; the YouTube page only says blocking happens "with unmuted playback without user interaction"). Default to `mute=1` and offer tap-to-unmute.
- **"Live ended" is not a separate player event.** The player goes to state 0 (ended), or the video switches to the replay. Detect the end authoritatively from our own control plane, since we called `transition(complete)`, or from `videos.list(part=liveStreamingDetails)` `actualEndTime` (1 unit). The second option is an inference about the field's behaviour **[unconfirmed]**.
- `modestbranding` no longer has any effect. `rel=0` now only limits related videos to the same channel. `controls=0` is allowed **[confirmed]** ([player parameters](https://developers.google.com/youtube/player_parameters)).

### 4.2 React Native (Expo SDK 54, RN 0.81.5)
- `react-native-youtube-iframe` 2.4.1 (published 2025-07-01) needs `react-native-webview` and has `baseUrlOverride`, `useLocalHTML`, `webViewProps`, `mute`, `play`, `onError` and `onChangeState` ([props](https://lonelycpp.github.io/react-native-youtube-iframe/component-props), npm registry).
  - Its `onError` only maps 4 cases (`invalid_parameter`, `HTML5_error`, `video_not_found`, `embed_not_allowed`), so **error 153 is not surfaced**.
  - Its default HTML is served from the maintainer's GitHub Pages.
- **Client identity requirement** **[confirmed]** ([Required Minimum Functionality](https://developers.google.com/youtube/terms/required-minimum-functionality)):
  - In WebViews the Referer is empty by default, and clients "must take action to provide their identity".
  - For local HTML, "setting the `baseUrl` parameter will set the `Referer`", using the app id in reverse-DNS form.
  - Wrappers must let developers pass the app id.
  - Without this we get error 153, which many WKWebView apps hit in 2025 **[secondary]** ([Google forum thread](https://discuss.google.dev/t/embedded-you-tube-videos-suddenly-stopped-working-in-ios-mobile-app/286662)).
- **Recommendation:** a small in-house `YouTubeLivePlayer` component built on `react-native-webview`, which works with Expo SDK 54 and needs no custom native code:
  - load our own HTML with `source={{ html, baseUrl: 'https://<app-id-or-our-domain>' }}`, or point it at a player page hosted on our verified domain
  - pass `postMessage` events to RN, including 153, 101/150 and `onAutoplayBlocked`
  - set `allowsInlineMediaPlayback` and `mediaPlaybackRequiresUserAction={false}` with muted start
  - test on both platforms. Use `react-native-youtube-iframe` with `baseUrlOverride` only if it proves equivalent.

### 4.3 Overlays, size and controls (the score bar question)
- **We cannot overlay our score bar on the player.** "Don't place overlays, frames, or other elements in front of any part of the player, including its controls" and "must not make changes to the YouTube player that are not explicitly described by the API documentation" **[confirmed]** ([Required Minimum Functionality](https://developers.google.com/youtube/terms/required-minimum-functionality)). Policy III.I(6) also bans modifying or blocking any part of the player, and III.F.2 bans obscuring YouTube attribution ([Developer Policies](https://developers.google.com/youtube/terms/developer-policies)).
  - Allowed: the score bar **above or below** the player in our own UI, or **burned into the video by the phone encoder**. The burned-in version is the creator's own content, so it also shows on YouTube and in the replay.
- Minimum viewport **200x200 px**, and **480x270** is recommended for 16:9. Controls must fit inside it. Only one autoplaying player per screen, and it must not start until more than 50% is visible. No touch or mouseover triggers on the player **[confirmed]** (same source).
- Hiding controls (`controls=0`) is documented, so it is allowed **[confirmed]** ([player parameters](https://developers.google.com/youtube/player_parameters)). Keep the controls, though: users need unmute and fullscreen, and the "YouTube" link must not be obscured.
- **Sponsors:** we may not sell sponsorships placed "on or within ... the YouTube player". Sponsors on a page or screen containing YouTube data are allowed only if non-YouTube content (our scorecard) "offers enough independent value" (III.G.1) **[confirmed]**. Sponsor logos burned into the organiser's own video are the organiser's content, and YouTube's paid-promotion disclosure rules apply ([live restrictions](https://support.google.com/youtube/answer/2853834)).
- Content must not be gated. We cannot charge users to watch an embed, or require an action such as signup to unlock it (III.F.3) **[confirmed]**. **Public matches must stay watchable without a SportStage login.**

## 5. Policy obligations
- **Terms and privacy** ([Developer Policies](https://developers.google.com/youtube/terms/developer-policies)) **[confirmed]**:
  - link to the YouTube Terms of Service and state that users are bound by them (III.A.1)
  - users must accept our privacy policy, which must reference and link the Google Privacy Policy and explain revocation through Google security settings (III.A.2)
  - clearly identify actions we take on the user's channel, and get **express consent before** creating, updating or deleting data on it (III.E.3)
  - users keep final control of what is published (III.C.3)
  - UX consequence: a "Create YouTube live for this match" confirmation that shows the title, the privacy setting and the channel.
- **Privacy choice vs "public only"**: Required Minimum Functionality makes users able to choose public, private or unlisted, but under its "Uploading videos" section ([RMF](https://developers.google.com/youtube/terms/required-minimum-functionality)). Whether that applies to `liveBroadcasts.insert` is **[unconfirmed]**. A public-only product is a compliance risk to raise in the audit. Mitigations: let the organiser change privacy in Studio, or offer `unlisted` with a note that it is not embeddable on the public feed.
- **Data storage** **[confirmed]**:
  - auth tokens may be kept as long as necessary (III.E.4(a))
  - most other Authorized Data must be deleted or refreshed **within 30 days** (III.E.4(c))
  - re-confirm authorisation every 30 days (III.E.4(b))
  - delete on user request within **7 days** (III.E.4(g))
  - delete within 7 days after a revocation in our app, and within 30 days after a revocation through Google (III.D.2.3)
  - no caching or storing of YouTube audiovisual content (III.E.1)
  - Storing our own broadcast and video ids long term: III.E.4 does not mention ids explicitly **[unconfirmed]**. Treat ids as data we created and refresh them in the 30-day job, or drop them once the match is archived.
- **Made for kids (COPPA)**:
  - Set `selfDeclaredMadeForKids` at insert; it cannot be changed through the API afterwards **[confirmed]** ([resource](https://developers.google.com/youtube/v3/live/docs/liveBroadcasts)).
  - On made-for-kids lives YouTube disables live chat and personalised ads **[confirmed]** ([live restrictions](https://support.google.com/youtube/answer/2853834)).
  - Embedders "must look up the Made For Kids status of each YouTube video that it embeds" and, if it is MFK, "turn off tracking" for that player (III.E.4(j)) **[confirmed]**. So no analytics or ad SDK events tied to MFK player sessions.
  - SportStage as a whole is not a Child-Directed API Client unless we target children. If we ever did, III.J forbids write actions, which would end the feature.
  - Default `false` for adult and open tournaments, with an organiser attestation, and `true` for school or junior events, decided by the organiser. This is a product decision, not legal advice.
- **Minors on stream**: streamers must be 16 or older. Streams featuring minors under 16 who are not visibly accompanied by an adult "may be removed or have their live chat disabled", and the channel can lose live access **[confirmed]** ([live restrictions](https://support.google.com/youtube/answer/2853834), [Get started](https://support.google.com/youtube/answer/2474026)). Junior badminton and cricket matches carry real enforcement risk. Require organisers to confirm adult supervision and consent, and never put minors' full names or schools in titles.
- **Copyright**:
  - every live stream is scanned. A Content ID match can replace the stream with a placeholder, then interrupt or terminate it
  - even licensed content can trigger this unless the channel is allowlisted **[confirmed]** ([copyright and live](https://support.google.com/youtube/answer/3367684))
  - the main risk at local grounds is **PA or DJ music and broadcast TV audio**
  - Recommend a "mute venue audio" or commentary-only audio option, and warn organisers.
  - A strike on **our fallback channel** affects all fallback matches, so it needs moderation and fast takedown.

## 6. Latency and encoder settings
- Official latency figures **[confirmed]** ([latency help](https://support.google.com/youtube/answer/7444635)):
  - Normal: highest quality, all features, no number given
  - Low: "most viewers ... less than 10 seconds"
  - Ultra-low: "most viewers ... less than 5 seconds", but it "may increase the chances that your viewers get buffering" and is more sensitive to ingest problems
  - Low and ultra-low both have no 4K
- Real-world glass-to-glass figures **[unconfirmed]**, from community and vendor reports: normal 15 to 30 s or more, low about 6 to 10 s, ultra-low about 3 to 5 s. Our device test plan should measure them.
- Ultra-low constraints from the API **[confirmed]**: nothing above 1080p, so **1080p is allowed** but 1440p and 4K are not. No closed captions and no stream delay. DVR with ultra-low: not stated in the API or help pages **[unconfirmed]**; test whether rewind works.
- Encoder settings **[confirmed]** ([encoder settings](https://support.google.com/youtube/answer/2853702)):
  - RTMP or RTMPS, with **RTMPS recommended**
  - H.264, HEVC or AV1
  - **keyframe every 2 s, never more than 4 s**
  - CBR
  - AAC 128 kbps, 44.1 kHz stereo
  - H.264 bitrates: **720p30 min 3 / recommended 8 Mbps**, **720p60 min 3 / recommended 8 Mbps**, 1080p30 5/14, 1080p60 6/17
  - The latency page suggests AV1 or HEVC for stability at low bitrates, which is worth testing on recent Android devices.
- Practical setting for phones on Indian 4G **[judgement]**: 720p30 H.264 at 3.0 to 4.5 Mbps CBR with adaptive step-down. The minimum YouTube "accepts" is 3 Mbps; going below it may cause stream-health warnings, which YouTube does not reject. Our uplink tests should drive this.
- RTMPS: use `cdn.ingestionInfo.rtmpsIngestionAddress` + `streamName`. A backup URL is available if dual push is ever wanted **[confirmed]** ([liveStreams](https://developers.google.com/youtube/v3/live/docs/liveStreams)).

---

## 7. Risks
1. **Embedding eligibility.** Live embeds need Advanced features (ID/video verification or channel history). Many grassroots organisers will be able to stream but not embed. Mitigations: a link-out card, the fallback channel, and onboarding guidance.
2. **Fallback channel limits.** Only 10 concurrent live streams per channel, an unknown daily creation limit, and a strike blocks every fallback match. All moderation risk is ours. A pool of verified channels might look like ban evasion if a pool channel gets struck **[judgement]**.
3. **Circumvention.** Moving a *restricted* organiser to our channel may count as circumvention. Fall back only when live streaming is not enabled or the channel is not connected, never when it is blocked.
4. **OAuth verification lead time** (officially up to 10 days, realistically weeks), plus the 7-day token expiry in Testing and the 100-user unverified cap. The production launch depends on verification.
5. **Quota.** 10,000 units per day is shared across all organisers, and polling dominates. A quota extension needs a compliance audit, which will scrutinise the overlay, privacy-choice and data-retention points.
6. **Error 153 in WebViews.** We must set the Referer through `baseUrl` or host the player on our own domain, and the `react-native-youtube-iframe` default does neither.
7. **Public-only vs the RMF privacy-choice rule** (applicability unconfirmed).
8. **Minors and music** cause takedowns or interruptions mid-match.
9. **Policy drift.** The quota costs changed from the older 50-unit figure, and help pages change often. Re-check before launch.

## 8. Unknowns to test with real accounts
- [ ] Encoder/API live on a fresh 0-subscriber, phone-verified channel: does it work, and is there a 24 h wait?
- [ ] Which call fails, and with which error, when the channel is not live-enabled (liveStreams vs liveBroadcasts insert) and when it is not embed-eligible (`invalidEmbedSetting` on insert, or a later silent `enableEmbed=false`)?
- [ ] The numeric scheduled-broadcast cap (`userBroadcastsExceedLimit`) and the daily creation limit, at phone-verified vs advanced level.
- [ ] Measured glass-to-glass latency for normal, low and ultra-low over Jio and Airtel 4G at 720p30, 3 to 4.5 Mbps, and whether DVR works on ultra-low.
- [ ] Whether `code_challenge` is accepted on the Web-application client, and the actual verification turnaround.
- [ ] How the iOS and Android WebView player behaves with `baseUrl` set (no 153), muted autoplay, and the end-of-live state.
- [ ] Whether III.E.4 allows keeping broadcast and video ids beyond 30 days (ask during the audit).

## 9. Recommended configuration
- OAuth:
  - Web-application client, redirect to an Edge Function, system browser via `openAuthSessionAsync`
  - scopes `youtube.force-ssl openid email`, with `access_type=offline&prompt=consent&include_granted_scopes=true`, PKCE (S256) and `state`
  - encrypted refresh token, refreshed monthly, `invalid_grant` treated as disconnected, revoke on disconnect
  - keep Testing status for internal QA only, and submit for verification early
- Connect-time probe: `channels.list(mine)`, then a `liveStreams.insert` probe, giving one of three states: `ready`, `notLiveEnabled` or `blocked`. Run the embed-eligibility probe once and cache it.
- `liveBroadcasts.insert`:
  - `status.privacyStatus=public`
  - `status.selfDeclaredMadeForKids=<organiser attestation, default false>`
  - `contentDetails.enableEmbed=true`
  - `latencyPreference=low`. Offer `ultraLow` as an opt-in for strong networks only; it is fragile on mobile uplinks.
  - `monitorStream.enableMonitorStream=false`
  - `enableAutoStart=true`, so the broadcast goes live when the phone connects with no transition race
  - `enableAutoStop=false`, so a 60-second network drop does not end the match. The server calls `transition(complete)` when the organiser ends the match, and a reconciler ends broadcasts that stay idle for more than about 15 minutes.
  - `enableDvr=true`, `recordFromStart=true`
  - This differs from the older blueprint (auto start off, unlisted). Either works; the auto-start choice removes the need to poll for `active` before going live.
- `liveStreams.insert`:
  - `cdn.ingestionType=rtmp`, `resolution=variable`, `frameRate=variable`, `isReusable=false` (one key per match, auto-cleaned)
  - give the phone only `rtmpsIngestionAddress/streamName`, held in memory only
- Encoder: 720p30 H.264 CBR at 3.0 to 4.5 Mbps (adaptive), 2 s GOP, AAC-LC 128 kbps 44.1 kHz stereo, RTMPS, with the score bar **burned into the video**.
- Player: our own WebView or IFrame wrapper, `baseUrl` or origin set to our domain or app id, muted autoplay, controls on, at least 480x270, score bar outside the player, and handlers for 101/150 (show "Watch on YouTube") and 100/153.
- Fallback channel: fully verified with advanced features, used only for not-connected or not-live-enabled organisers, at most 10 concurrent matches, then overflow to the Cloudflare path behind the existing flag.
