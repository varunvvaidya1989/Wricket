# Live video under 2 seconds: plan

Status: **proposed, not started** (15 December 2026). Decision needed: which option below.

## Where the delay is today

| Path | Today | Under 2 s? |
|---|---|---|
| Live score (Realtime broadcast, stage 1) | Sub-second after the scorer taps | Yes, already |
| Live video: phone → RTMPS → Cloudflare → HLS → viewer | Several seconds (not yet measured end to end) | No |

HLS delivers video as short downloaded segments. Even Cloudflare's low-latency HLS mode buffers a few seconds, so tuning alone cannot reliably reach under 2 s.

A side effect today: the viewer's score bar is drawn by the app from the live score feed, so it runs ahead of the video by the video delay and can spoil a wicket or a six (see `lib/streaming/spoilerGuard.ts`).

## What gets under 2 s: WebRTC (WHIP in, WHEP out)

From [Cloudflare Stream: Ultra-low latency with WebRTC](https://developers.cloudflare.com/stream/webrtc-beta/) (checked 15 December 2026):

- Generally available; under 500 ms viewer latency; no fixed limit on concurrent viewers.
- Same price as today: $1 per 1,000 minutes delivered. No storage, because nothing is recorded.
- The phone publishes to `webRTC.url` (WHIP; the URL contains the broadcast secret, treat it like a stream key). Viewers play `webRTCPlayback.url` (WHEP).
- Signed URLs can be enabled on the input ([browser tutorial](https://developers.cloudflare.com/stream/examples/browser-based-webrtc/)); the token format for WHEP still needs verifying.
- Codecs: H.264 Constrained Baseline 3.1 (`42e01f`), VP8, VP9. No B-frames.
- React Native options listed by Cloudflare: `react-native-webrtc`, `react-native-whip-whep`.

### Limitations that matter for us

- **No recording**, so no replay after the match and no clips or highlights later.
- **No mixing protocols.** A WHIP input can't be played over HLS, and an RTMP input can't be played over WHEP. Each stream is either near-instant or replayable.
- No viewer counts, broadcast metrics or player metrics.
- No restreaming (simulcast) to other platforms, e.g. YouTube.
- No buffer: on weak 4G at a ground the picture drops quality or freezes briefly, instead of buffering and catching up.

## Work needed

| Area | Change |
|---|---|
| Streaming phone (publisher) | Replace `react-native-nitro-rtmp-publisher` with a WebRTC/WHIP publisher. Redo quality presets (H.264 baseline or VP8, no B-frames, about 30 fps), reconnect, landscape, keep-awake and the score bar overlay. New native build. **Largest piece.** |
| Viewer | WHEP player for live in the app (`react-native-webrtc` or `react-native-whip-whep`); browsers have WebRTC built in. Reconnect and refresh of the signed URL. Replays keep the HLS player. |
| Backend | `stream-create` creates the input and records the stream's latency mode. `stream-credentials` returns the WHIP URL (a secret). `stream-playback` returns a signed WHEP URL. Check which webhook events WebRTC inputs send. |
| Contract | `MatchStream.latencyMode: 'INSTANT' \| 'STANDARD'`; the copy explains that instant streams have no replay. |
| Testing | Real end-to-end latency, WHEP signed tokens, webhook events, and above all weak-signal behaviour at a ground. Update `device-test-plan.md`. |

## Options

1. **Per-stream choice (recommended).** The organiser picks "Instant (no replay)" or "Standard (with replay)" when going live. Both paths stay. Behind a feature flag until device tests pass.
2. **WebRTC only.** Everything is near-instant; we lose replays and the clips plan.
3. **Publish both from the phone (WHIP and RTMP).** This doubles uplink and battery on a phone at the ground. Not recommended.
4. **Tune the current HLS path only.** Set 2 s keyframes and keep the player at the live edge. Cheap and a partial gain, but not reliably under 2 s. Worth doing in any case.

## Next step

A 1–2 day prototype:
1. Create a WebRTC input.
2. Publish from one Android phone with `react-native-webrtc` over WHIP.
3. Play it in the app and in a browser over WHEP.
4. Measure glass-to-glass latency on good wifi and on weak 4G at a ground.
5. Check signed WHEP URLs and webhook events.

If it holds up, build option 1 behind a flag.
