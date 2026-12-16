# Burning the score bar into the stream (phase 2 research)

Status: research only, nothing built. Date: 2026-12-15.
Goal: draw the live score bar into the video frames on the streaming phone,
before encoding, so YouTube viewers, embeds and replays see it.

Sources read:
- Our code: `components/streaming/publisher/{Publisher.tsx,types.ts,GoLiveScreen.tsx}`,
  `components/streaming/{StreamScoreBug,RacquetScoreBug}.tsx`, `lib/streaming/contract.ts`,
  `components/streaming/streamViewModel.ts`, `package.json`, `app.json`, `patches/`.
- Wrapper `react-native-nitro-rtmp-publisher@1.0.4` as installed in `node_modules/`
  (`src/specs/RtmpPublisher.nitro.ts`, `android/build.gradle`,
  `android/.../HybridRtmpPublisherView*.kt`, `ios/HybridRtmpPublisherView*.swift`, `podspecs/`).
- RootEncoder source at tag 2.6.1 (github.com/pedroSG94/RootEncoder, tag `2.6.1`).
  The wrapper uses the fork `com.github.Fluxlabs-tech.RootEncoder:library:2.6.1-zoop`, which
  `android/build.gradle` says adds one patch (SNI on the TLS socket), so the GL code is upstream 2.6.1.
- HaishinKit.swift source at tag 2.2.5 (github.com/HaishinKit/HaishinKit.swift), including
  `HaishinKit/Sources/Docs.docc/videomixing.md` and `Examples/iOS/PublishViewModel.swift`.

Versions confirmed: wrapper 1.0.4 (MIT, Fluxlabs). Android RootEncoder fork 2.6.1-zoop.
iOS HaishinKit + RTMPHaishinKit 2.2.5 (podspecs the wrapper ships, injected by its config plugin).
react-native-nitro-modules 0.37.2, Expo SDK 54 (`expo ~54.0.36`), RN 0.81.5, new arch on.
`react-native-view-shot` 4.0.3 is already a dependency (used by `lib/wricket/presentation/capturePoster.ts`).
`patches/` has no patch-package. It holds a SHA-checked string-replace patch applied by
`scripts/patch-expo-sqlite-web.mjs` in `postinstall`.

## 1. What the wrapper has today

The JS API is one Nitro HybridView, `RtmpPublisherView`, plus `requestRtmpPermissions`. Its methods
include prepareVideo/Audio, start/stopPreview, start/stopStream, switchCamera, setAudioMuted,
setStreamRotation, setAutoReconnect, recording, zoom/exposure/torch, PiP, and listeners for
connection, bitrate and thermal events.

**There is no overlay, watermark, image or text method.** The only video-effect hook is
`setBeautyFilterEnabled(bool)`. It is a useful precedent because it shows both platforms already
run a custom render stage in the right place:
- Android: `applyBeautyFilter()` calls `camera.glInterface.setFilter(WhiteningBeautyFilterRender)`
  on `RtmpCamera2` + `OpenGlView`. It is re-applied after every `startPreview`, because
  `stopPreview` tears down the GL pipeline and all filters (`HybridRtmpPublisherView.kt` ~1240-1270, 1857).
- iOS: a CoreImage `VideoEffect` registered on `mixer.screen`. The method switches the mixer to
  `VideoMixerSettings(mode: .offscreen)` and sizes `screen.size` to the oriented encoder size.
  It never switches back to passthrough, because the first switch stalls the pipeline for about
  2 s (`HybridRtmpPublisherView+Capture.swift` ~430-515).

`camera` (Kotlin `internal`) and `mixer` (Swift internal) are not reachable from another
Gradle module or pod. **So an overlay needs native changes inside the wrapper.** A separate
module cannot reach in.

## 2. Android: RootEncoder 2.6.1

Relevant classes (`encoder/.../input/gl/render/filters/`):
- `object/ImageObjectFilterRender`: `setImage(Bitmap)`, `setAlpha`, `setScale(x%, y%)`,
  `setPosition(x%, y%)` / `setPosition(TranslateTo.BOTTOM_LEFT …)`, `setDefaultScale(streamW, streamH)`
  (1 image px = 1 stream px). Position and scale are percentages of the frame.
- `object/TextObjectFilterRender`: one line of text drawn with a `Paint` into a bitmap. Too limited
  for our two-row and multi-segment bars.
- `AndroidViewFilterRender`: draws an Android `View` into a `Surface` on a **busy loop thread that
  redraws continuously** (`startRender()`), at preview size, falling back to the main thread on
  error. That is expensive and a poor fit for a Fabric/React view. **Do not use it.**
- `BaseFilterRender.setRenderMode(RenderMode.PREVIEW | OUTPUT | ALL)`: `MainRender.drawFilters(isPreview)`
  skips filters by mode. So **the overlay can go to the encoder only (OUTPUT) or to both (ALL).**

How to update cheaply: `setImage(bitmap)` only stores the bitmap and sets `shouldLoad`. On the next
frame the GL thread deletes the old texture and uploads the new one (`TextureLoader.load`, one
`texImage2D`). For a bitmap of about 1280×100 that upload is well under 1 ms and happens once per
score change. Caveats from the source:
- `TextureLoader.load` **recycles the bitmap after upload**. Keep your own copy, or the source bytes,
  so you can re-attach after a preview restart.
- `setImage`, `setScale` and `setPosition` write fields the GL thread reads without locking. Set the
  scale and position once, and swap only the image (a benign race: at worst one frame shows the old
  image). Decode the PNG with `BitmapFactory` on a background executor, never on the GL thread.
- Filter add/remove calls go through `OpenGlView.filterQueue`, which applies one action per frame on
  the GL thread. Calls are safe from any thread.

Per-frame cost: every object filter runs one **full-frame** FBO pass (the shader samples the
camera texture plus the object texture for every pixel), not just a small quad. At 1280×720 that is
about 0.9 Mpx per pass. With `RenderMode.ALL` it runs twice per frame (once for preview, once for
the encoder), so roughly 55–110 Mpx/s at 60 fps. Any GPU from the last 6–8 years handles this in
well under 1 ms per pass. Expected impact: negligible at 720p30, small at 720p60 on budget Mali or
Adreno parts. **This must be measured** (section 5). `OUTPUT` halves the cost.

Orientation and camera switch:
- Filters draw before `drawScreen(...streamRotation, flips)`, in the encoder frame space.
- We lock the screen to landscape with `autoRotateStream={false}`, so `streamRotation` stays
  constant and the overlay keeps its place.
- If stream rotation or flips were ever used, the overlay would rotate or mirror with the frame. We
  set `mirrorStream={false}`, so the text will not be mirrored. If that changes, counter-flip the
  overlay with a horizontally flipped bitmap.
- `switchCamera()` only calls `camera.switchCamera()` and keeps the GL context, so **the overlay
  survives a camera switch**.
- `Publisher.applyProfile()` / `start()` call `stopPreview` + `startPreview`, which destroys the
  filter. **Re-attach it in `startPreviewInternal` exactly like `applyBeautyFilter()`.**

Conflict to fix: `applyBeautyFilter` uses `glInterface.setFilter(f)`, which is `FilterAction.SET`
and **replaces the filter at index 0**. With the overlay attached, turning beauty on would delete
the overlay. We never enable beauty, but the fork should switch beauty to `addFilter(0, f)` and
`removeFilter(f)`.

Code to add in the wrapper (Kotlin sketch):
```kotlin
internal var overlay: ImageObjectFilterRender? = null
internal var overlaySpec: OverlaySpec? = null        // png bytes + x,y,w,h in % of frame
override fun setOverlayImage(path: String, x: Double, y: Double, w: Double, h: Double) {
  ioExecutor.execute {                                // decode off the GL/JS thread
    val bmp = BitmapFactory.decodeFile(path) ?: return@execute
    overlaySpec = OverlaySpec(bmp.copy(ARGB_8888, false), x, y, w, h); applyOverlay()
  }
}
internal fun applyOverlay() = safe("applyOverlay") {   // also called from startPreviewInternal
  val spec = overlaySpec ?: run { overlay?.let { camera.glInterface.removeFilter(it) }; overlay = null; return@safe }
  val f = overlay ?: ImageObjectFilterRender().also {
    it.setRenderMode(RenderMode.ALL); camera.glInterface.addFilter(it); overlay = it }
  f.setImage(spec.bitmap.copy(ARGB_8888, false))      // loader recycles its input
  f.setScale(spec.w.toFloat(), spec.h.toFloat()); f.setPosition(spec.x.toFloat(), spec.y.toFloat())
}
override fun clearOverlay() { overlaySpec = null; applyOverlay() }
// stopPreview(): overlay = null (GL torn down); keep overlaySpec.
```

## 3. iOS: HaishinKit 2.2.5

API (`HaishinKit/Sources/Screen/`): everything is `@ScreenActor`.
- `mixer.screen.addChild(_:)` / `removeChild(_:)`.
- `ImageScreenObject.cgImage`. Setting it calls `invalidateLayout()`.
- `ScreenObject` has `size`, `layoutMargin`, `horizontalAlignment`, `verticalAlignment`,
  `isVisible` and `cornerRadius`.
- `TextScreenObject` exists but is single-style text, too limited for our bars.
- `VideoEffect.execute(CIImage) -> CIImage` is the alternative: composite a cached `CIImage`
  over the frame.
- **ScreenObjects only render in `.offscreen` mode.** The wrapper uses `.passthrough` unless beauty
  is on. The upstream doc `Docs.docc/videomixing.md` shows exactly this use case: a bottom-aligned
  PNG via `ImageScreenObject`.

Runtime update: set `imageObject.cgImage = newImage` inside `Task { @ScreenActor in … }`.
- The container re-lays out only invalidated children (`ScreenObjectContainer.layout`). The renderer
  caches the converted image per object (`images[screenObject]`), so the per-frame cost is one
  composite, and the PNG decode and convert happen once per update.
- Decode with `CGImageSource` off the actor.

Performance:
- `Screen` defaults to `ScreenRendererByCPU`: vImage, which converts YUV→ARGB, blends and converts
  back on the CPU every frame. That is a real CPU and heat cost at 720p60.
- `screen.isGPURendererEnabled = true` switches to `ScreenRendererByGPU` (CoreImage on Metal). The
  upstream example app enables it by default (`Examples/iOS/PreferenceViewModel.swift`). The wrapper
  never sets it. **Recommend turning it on together with offscreen mode, then measuring.**
- Offscreen frames are paced by a DisplayLink. The wrapper must keep `mixer.setFrameRate(fps)` in
  sync, because `MediaMixer.setFrameRate` sets `displayLink.preferredFramesPerSecond` in offscreen mode.

Preview, orientation and camera switch:
- The screen output feeds both `previewView` and the stream, so **the streamer sees the overlay in
  the preview too.** There is no output-only mode like Android's.
- `screen.size` must match the oriented encoder size. Today the wrapper sets it only inside
  `applyBeautyFilter`, so the fork must also set it on every `prepareVideo` (profile change).
- The mixer and screen persist across publish cycles and camera switches (`attachVideo`), so the
  overlay object survives a camera switch.
- Do the passthrough→offscreen switch once, at preview start, never mid-stream, because of the
  ~2 s stall. The wrapper's comment notes that offscreen mode composites about 3 stale frames on a
  camera switch; it already masks this.

Swift sketch:
```swift
@ScreenActor let overlayObject = ImageScreenObject()
func setOverlayImage(path: String, x: Double, y: Double, w: Double, h: Double) throws {
  guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
        let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return }
  let size = orientedEncodedSize(); let mixer = self.mixer
  Task {
    await Task { @ScreenActor in
      mixer.screen.size = size; mixer.screen.isGPURendererEnabled = true
      overlayObject.size = .init(width: size.width * w / 100, height: size.height * h / 100)
      overlayObject.layoutMargin = .init(top: size.height * y / 100, left: size.width * x / 100, bottom: 0, right: 0)
      overlayObject.cgImage = img
      if overlayObject.parent == nil { try? mixer.screen.addChild(overlayObject) }
    }.value
    await mixer.setVideoMixerSettings(VideoMixerSettings(mode: .offscreen)) // no-op once offscreen
  }
}
```
Watch out: `ImageScreenObject` draws `cgImage` at its native pixel size and crops it if it overflows
(`makeImage`); setting `size` does not scale it. **Render the PNG at the exact output pixel size**
(see section 4) and use `size = .zero`.

## 4. Producing the overlay image

| | (a) Native drawing from JSON | (b) `react-native-view-shot` capture | (c) Skia / other |
|---|---|---|---|
| Visual match with our React bars | Re-implemented twice (Kotlin Canvas, Swift CoreGraphics/CoreText). Custom fonts must be loaded natively from assets. It drifts over time. | **Pixel-identical, one source of truth** (`StreamScoreBug`, `RacquetScoreBug`), same fonts | Needs a third Skia implementation |
| Cost per update | ~1–3 ms native draw, no bridge | Capture of ~1280×110 px: draw + PNG encode ~10–40 ms native, then a file path to native and a decode of ~2–5 ms. Fine for updates every 5–30 s (racquet) and per ball (cricket, ~every 30 s or more). | Similar to (b), but adds `@shopify/react-native-skia` (several MB) |
| Works while JS is busy or backgrounded | Yes | No: needs React to render (screen off or backgrounded means a frozen bar) | No |
| Complexity | High (2 layouts × 2 sports × 2 platforms) | Low: a hidden broadcast-size view + `captureRef` | Medium–high |
| Expo SDK 54 | Fine (native code in the fork) | Already installed and used (`capturePoster.ts`), works with new arch | New native dependency |

**Recommendation: (b) for v1**, with a native API that only takes an image, so (a) can replace it
later without API churn. Details:
- Render a dedicated, invisible "broadcast" instance of the bar laid out for the **1280×720 reference
  frame**: width `1280 / PixelRatio.get()` dp for cricket; for racquet, the bug's natural size
  scaled up. Use `collapsable={false}` and place it off-screen (for example `left: -10000`). Do not
  use `opacity: 0`, which can produce transparent captures. Capture with
  `captureRef(ref, { format: 'png', result: 'tmpfile', width, height })` to get exact output pixels.
- Pass the **file path** to native, not base64. That keeps 20–60 KB strings off the JS bridge.
  Native decodes off-thread and deletes the file.
- Coalesce updates: capture on snapshot `key` change, at most one in flight, and the last one wins.
  For lower profiles (854×480, 640×360) keep the 1280-based PNG and let the GPU or CoreImage scale
  it; Android `setScale` takes percentages. On iOS, re-capture at the profile's size, because
  `ImageScreenObject` does not scale.
- Use the 1280-wide layout for the cricket bar (`WIDE_BAR_MIN_WIDTH = 560`), so the stream always
  gets the wide single-row bar. Add a `broadcast` prop to choose 2× type sizes suited to 720p TV
  viewing.

## 5. Recommended architecture

```
GoLiveScreen ── score snapshot (cricket ScoreBugSnapshot | RacquetScoreSnapshot)
   └─ <BroadcastOverlayRenderer snapshot=… profile=…>   (hidden, off-screen, broadcast layout)
        └─ on key change → captureRef → publisher.setOverlay({ path, rect })
Publisher.tsx (PublisherHandle)          Fork of rtmp publisher (native)
  setOverlay(o: OverlayImage): void  ──►  setOverlayImage(path, x, y, w, h)   // % of frame
  clearOverlay(): void               ──►  clearOverlay()
```
```ts
// components/streaming/publisher/types.ts (addition)
export interface OverlayImage {
  /** Local PNG from captureRef(result: 'tmpfile'); native deletes it after decoding. */
  path: string;
  /** Placement in % of the output frame (0–100), origin top-left. */
  rect: { x: number; y: number; width: number; height: number };
}
// PublisherHandle: setOverlay(image: OverlayImage): void; clearOverlay(): void;
```
Native keeps the last image and re-applies it after every `startPreview` and profile change.
`Publisher.web.tsx` implements both as no-ops. Put it behind a flag (`streamBurnInScore`) so it can
be turned off per stream.

App-side consequences:
- **On the streaming phone, hide the React bug** when burn-in is on. iOS always shows the overlay
  in the preview. On Android use `RenderMode.ALL` for the same WYSIWYG result, or `OUTPUT` and keep
  the React bug.
- **In-app player: the bar would show twice.** Store `burnedInScore: true` on the stream and hide
  `StreamScoreBug` / `RacquetScoreBug` in `StreamPlayer` when it is set. The burn-in is frame-synced
  by construction, so the spoiler guard is not needed for it.
- **The burned-in bar is public, on YouTube and in replays, forever.** Render the guest-safe level
  (racquet `detail: 'HEADLINE'`, or whatever product approves). Cricket shows player names: confirm
  this is acceptable under privacy and policy for junior or club matches. It cannot be removed from
  a replay later.

Shipping options:
1. **Fork the wrapper (recommended).** Vendor it as a local package, for example
   `mobile/modules/rtmp-publisher` referenced with `file:`, or a git dependency on our fork.
   - The license is MIT. Add two methods to `src/specs/RtmpPublisher.nitro.ts`, re-run `nitrogen`
     (pin the nitrogen version that matches `react-native-nitro-modules@0.37.2`) and commit the
     generated code.
   - The existing `app.plugin.js` keeps working; point the plugin entry in `app.json` at the package
     name.
   - This also lets us fix the beauty `setFilter` conflict and the iOS `screen.size` sync.
2. Patch in place with our SHA-checked `postinstall` patch mechanism. This is viable only for
   Kotlin/Swift edits. A spec change also changes the nitrogen output (C++/JNI/Swift bridges),
   which makes the patch large and fragile. Not recommended.
3. Separate local Expo module: **not possible** without patching the wrapper anyway, because
   `camera` and `mixer` are internal.

Device test plan additions (extend `device-test-plan.md`):
- 30-minute runs at STANDARD 720p30 and SMOOTH_60 720p60 with burn-in on versus off, on a budget
  Android, a mid-range Android, and an iPhone 12-class phone. Record dropped frames (encoder fps
  versus target), thermal state over time, battery drain, CPU and GPU use, and `onBitrateChange`.
- 60 fps: confirm the output stays at 60 with the overlay; on iOS also check the DisplayLink pacing.
- Rapid updates (a cricket over bowled quickly, a badminton rally burst): no flicker, no stale bar,
  no memory growth (bitmaps are released).
- Camera switch mid-stream: overlay stays, is not mirrored, keeps its position.
- Profile change (`applyProfile`) and reconnect: the overlay comes back; on lower profiles it has
  the right size and position.
- Orientation: lock confirmed, both landscape directions (left and right). The overlay must be
  upright in the YouTube output, not just in the preview.
- App backgrounded or screen locked on Android while live: the stream continues and the bar freezes
  (document this). Returning to the app resumes updates.
- Verify on YouTube watch page, embed, and VOD replay; text legible at 480p/360p player qualities.
- iOS: the first enable of offscreen mode happens before going live (no 2 s stall mid-stream).

Risks:
- iOS offscreen compositing adds CPU/GPU load and heat. 720p60 may need the overlay disabled or a
  lower profile when thermal state is `.serious`. The heat events from `mapThermal` can drive this.
- Owning a fork of a young (1.x) wrapper: we must merge upstream fixes ourselves.
- view-shot off-screen capture on Fabric and iOS can return blank images on some devices. The
  fallback is an on-screen capture behind the preview or option (a).
- Freezing while backgrounded; the privacy and permanence of burned-in data; double bar in our
  own player if the flag is not respected.
- The bitmap-recycle and thread-race details in RootEncoder (section 2). Mishandling them causes
  crashes such as "Can't call getWidth() on a recycled bitmap".

## 6. Rough effort (one engineer)

| Work | Estimate |
|---|---|
| Fork and vendor the wrapper, nitrogen regen, build in EAS dev clients | 1–2 days |
| Android native (`ImageObjectFilterRender`, re-attach, beauty fix) | 2 days + 1–2 days device testing |
| iOS native (offscreen + GPU renderer, `ImageScreenObject`, `screen.size` sync) | 2–3 days + 2 days device testing (needs a Mac) |
| JS: broadcast layouts for both bars, capture hook, `PublisherHandle` API, flag | 2–3 days |
| Player double-bar handling, stream flag, guest-safe content decision | 1 day + product/privacy sign-off |
| **Total** | **about 2–3 weeks**, of which about 1 week is device testing |
