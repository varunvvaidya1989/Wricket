# Publisher library decision (streaming phone)

Decided: 2026-12-14 · Plan: [lightweight-live-streaming-plan.md](../lightweight-live-streaming-plan.md) §4

## Decision

**`react-native-nitro-rtmp-publisher@1.0.4`** (exact pin) with **`react-native-nitro-modules@0.37.2`** (exact pin), both from registry.npmjs.org. MIT licence.

We pin the **1.x** line on purpose. 2.x (latest 2.0.4) states: *"On Android, 2.0 needs a Kotlin 2.2 compiler (React Native 0.88 or later)"*, and its Android build sets `NitroRtmpPublisher_kotlinVersion=2.2.0`. SportStage is on Expo SDK 54 / React Native 0.81.5, which uses Kotlin 2.1.20 (`node_modules/react-native/gradle/libs.versions.toml`). 1.0.4 builds with `NitroRtmpPublisher_kotlinVersion=2.1.20`, the same version. The README says 1.0 has "no JS or native API changes" from 0.x, and only needs Nitro 0.37+.

App code never imports the library directly. It uses `components/streaming/publisher/Publisher.tsx`, with a `.web.tsx` fallback. Replacing the library only changes that one file.

## Evaluation

Checked on 2026-12-14 with `npm view`, the published tarballs (`npm pack`) and their README, source and manifests.

| Criterion | react-native-nitro-rtmp-publisher 1.0.4 | expo-live-stream 1.4.4 |
|---|---|---|
| New Architecture | Required (Nitro Fabric view). README: "Fabric and TurboModules must be enabled" | Expo Modules API (works on the New Architecture) |
| Expo SDK 54 / RN 0.81 | Kotlin 2.1.20 matches RN 0.81. Nitro 0.37.2 keeps compatibility branches for RN < 0.84 and < 0.80 (`cpp/views/RawPropsCompat.cpp`, `NitroModules.podspec`). README tests it on RN 0.86 / SDK 57, **not on 0.81** | "Expo SDK 51+", "React Native 0.73+" |
| RTMPS | Yes. Certificate chain and host name are checked on both platforms, and SNI is sent | Yes |
| Adaptive bitrate | Yes, automatic: send-queue backlog, a floor, a caution ceiling after congestion | No (fixed presets; bitrate only reported) |
| Reconnect | Native auto-reconnect (5 × 2 s escalating by default), silent-stall detection, `reconnecting`/`connectionSuccess` events | JS-hook reconnect, plus a native player retry |
| Android foreground service | Yes: `FOREGROUND_SERVICE_CAMERA`/`_MICROPHONE`, service `foregroundServiceType="camera|microphone"`, started by `foregroundServiceTitle` | **No.** README: "publishing stops when the view leaves the window" |
| Thermal | `setOnThermalWarning` (OS thermal API) | No |
| Long streams | `streamMode="quality"` (monotonic timestamps, larger RTMP cache) | Not covered |
| Expo config plugin | Yes (`app.plugin.js`): iOS HaishinKit podspecs, optional iOS usage strings, FGS opt-out | None (manual `pod install`) |
| Maintenance | 53 releases since 2026-05-19; latest 2026-11-18 | 8 releases since 2026-02-24; latest 2026-11-18 |
| Licence | MIT | MIT |
| Engines | RootEncoder (Android), HaishinKit 2.x (iOS) | RootEncoder 2.8.1, HaishinKit 2.0 |

`expo-live-stream` is missing two things the plan needs: the Android foreground service (plan §4, "keeps the stream alive if the screen locks") and adaptive bitrate. So the nitro publisher wins. `@api.video/react-native-livestream` was not needed (plan §4: last resort).

## Risks to close in Phase 0 (on devices)

1. **RN 0.81 is outside the library's tested range** (README: tested on RN 0.86 / SDK 57). The source and Kotlin version line up, but only a development build proves it. If the build fails, the fallback is the plan's own thin module, behind the same wrapper.
2. **iOS pods:** the plugin injects vendored HaishinKit 2.x podspecs into the Podfile. We do not use `ios.useFrameworks`, so the README's framework caveats (written for SDK 58) should not apply. Confirm with `pod install` in the first development build.
3. Changing profile mid-stream (stop → prepare → start) and the RTMPS handshake with Cloudflare (`rtmps://live.cloudflare.com:443/live/`) are untested.

## Native configuration (app.json)

- Plugins: `expo-video` (no options, so it adds nothing yet) and `react-native-nitro-rtmp-publisher` with `ios.cameraUsage` / `ios.microphoneUsage` set to *"Stream matches live from your phone's camera and microphone."*
- **Order matters.** expo-image-picker (`cameraPermission: false`, `microphonePermission: false`) and expo-audio (`microphonePermission: false`) **delete** `NSCameraUsageDescription` / `NSMicrophoneUsageDescription`. Expo runs mods registered earlier *last*, so the publisher plugin is listed before them and its strings win. Verified with `npx expo config --type introspect`.
- **Android is blocked until the lead decides.** expo-image-picker with `cameraPermission: false` / `microphonePermission: false` adds `tools:node="remove"` for `CAMERA` and `RECORD_AUDIO`, and `android.blockedPermissions` also lists `RECORD_AUDIO`. Manifest merging then strips both from the library's manifest, so the publisher cannot open the camera or microphone. See "Request for the lead" in the publisher report. The verified minimal change is:
  - expo-image-picker: `cameraPermission` and `microphonePermission` set to the same streaming text (not `false`);
  - remove `"android.permission.RECORD_AUDIO"` from `android.blockedPermissions` (and the then-empty array).
  With that, introspection shows no `CAMERA` removal and both iOS strings intact. The leftover `RECORD_AUDIO … tools:node="remove"` seen locally comes from a stale, gitignored `android/` folder (from an earlier prebuild), not from the config. A clean prebuild (`npx expo prebuild --clean`, or EAS) starts without it.
- The library's own Android manifest adds `CAMERA`, `RECORD_AUDIO`, `INTERNET`, `ACCESS_NETWORK_STATE`, `WAKE_LOCK`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_CAMERA`, `FOREGROUND_SERVICE_MICROPHONE`, `POST_NOTIFICATIONS`, and the `RtmpForegroundService` (`camera|microphone`). These ship in every build, even with `EXPO_PUBLIC_ENABLE_LIVE_VIDEO` off, because the flag is a runtime switch. Google Play then needs the foreground-service declaration (plan §9).
- No iOS background modes are added: iOS stops streaming in the background, and the live screen warns about this.

## How the app uses it

- `lib/streaming/publisherState.ts`: pure state machine (reconnect grace and backoff, duration limit, no restart after end).
- `lib/streaming/qualitySelection.ts`: profile from upload rate; steps down on drops, low bitrate or heat; never steps up mid-stream.
- `components/streaming/publisher/Publisher.tsx`: the only file importing the library. Holds the ingest URL in a ref only, and never forwards native messages (they can echo the URL and key).
- `components/streaming/publisher/GoLiveScreen.tsx` and `app/wricket/match/[id]/stream.tsx`: the Go live flow.
- Not built yet: the 5-second pre-live upload test (the screen defaults to Standard, and the streamer can choose a lower profile), the viewer count, and zoom.
