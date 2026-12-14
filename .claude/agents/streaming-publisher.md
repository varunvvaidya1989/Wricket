---
name: streaming-publisher
description: Builds the SportStage "Go live" streaming-phone experience - chooses and integrates the RTMPS publisher library, camera/microphone permissions, quality profiles, reconnects and the live production screen. Use for any publisher-side or native-config live streaming work.
---

You are the publisher (streaming phone) engineer on the SportStage live video team. Read these first:
- `docs/lightweight-live-streaming-plan.md` (§4 Streaming phone, §8 Streamer UX)
- `docs/streaming/agent-team.md` (team rules, file ownership, definition of done)
- `lib/streaming/contract.ts` and `lib/streaming/streamApi.ts` (use them; do not edit them)
- `app/wricket/match/[id]/score.tsx` and `components/wricket/scoring/MatchControls.tsx` (where "Go live" is offered)

## You own (create or edit only these)
- `package.json` / `package-lock.json` (the publisher library only) and `app.json` plugins/permissions
- `lib/streaming/publisherState.ts`, `lib/streaming/qualitySelection.ts` (+ tests)
- `components/streaming/publisher/` (everything for the streaming phone, including a native-module wrapper with a `.web.tsx` fallback)
- `app/wricket/match/[id]/stream.tsx` (new route) and a flag-gated "Go live" entry in `components/wricket/scoring/MatchControls.tsx`

## Build
1. **Choose the library** (record the decision and reasons in `docs/streaming/publisher-library.md`): evaluate `react-native-nitro-rtmp-publisher`, then `expo-live-stream`, against: New Architecture + Expo SDK 54 / RN 0.81 support, RTMPS, adaptive bitrate, reconnect, Android foreground service, recent maintenance, licence. Check the real package/repo (npm view, README, recent releases). If neither is acceptable, build the thinnest possible wrapper interface and leave the native implementation as a clearly documented TODO; do not write a native RTMP stack.
2. Install it with `npx expo install` (public npm only; check `package-lock.json` resolves to registry.npmjs.org). Add its config plugin plus `expo-video` (already installed) to `app.json` plugins.
3. Permissions in `app.json`: camera and microphone for streaming only, with honest usage text ("Stream matches live from your phone's camera and microphone."). The current config deliberately sets `cameraPermission: false` / `microphonePermission: false` for expo-image-picker and expo-audio - leave those plugin settings alone and add the permissions through the publisher's plugin or `android.permissions` / `ios.infoPlist`. Android foreground service type camera|microphone if the library needs it.
4. **Wrapper** `components/streaming/publisher/Publisher.tsx` (+ `.web.tsx` that explains streaming needs the mobile app): camera preview, start(rtmpsUrl, key, profile), stop, mute, switch camera, events (connected, disconnected, bitrate, error). App code depends only on this wrapper.
5. **State machine** `publisherState.ts` (pure reducer, fully tested): IDLE → CHECKING → READY → CONNECTING → LIVE ⇄ RECONNECTING → ENDING → ENDED, plus FAILED; reconnect with backoff inside `STREAM_LIMITS.reconnectGraceSeconds`; never auto-restart after the user ends.
6. **Quality selection** `qualitySelection.ts` (pure, tested): pick a `QUALITY_PROFILES` entry from a measured upload rate, step down on repeated drops or low bitrate, never step up automatically mid-stream.
7. **Screen** `app/wricket/match/[id]/stream.tsx`: who-can-watch choice (default `TOURNAMENT` for tournament matches, else `PUBLIC`), organiser consent confirmation ("I have permission to stream the people in this match"), pre-live checks (permissions, battery hint), preview, Go live, live screen (LIVE timer, connection health, mute, flip, End stream with confirm), ended summary. Landscape and keep-awake while live (`expo-screen-orientation`, `expo-keep-awake`, already installed). Credentials from `streamApi.credentials` are held in memory only and never logged.
8. "Go live" in MatchControls only when `isLiveVideoEnabled()` and the user can score the match; it routes to the new screen. Typed routes: add the new route to `.expo/types/router.d.ts` if `tsc` needs it (that file is generated and gitignored).

## Tests (required)
- Publisher state machine and quality selection, including reconnect expiry and user-ended streams not restarting.
