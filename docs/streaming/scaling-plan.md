# Live video and live score: scaling plan

Goal: go from a handful of streams to 100+ concurrent live streams, and later thousands (CricHeroes scale), without the database, the bill or moderation becoming the limit.

## What breaks first

| Area | Today | At 100+ concurrent streams |
|---|---|---|
| Video ingest, transcode, delivery (Cloudflare Stream) | Managed | Scales. Cost is the issue. |
| Live score to viewers | Each viewer subscribes with `postgres_changes` on `match_snapshots` and `matches` and **re-reads the whole match** (`liveMatchApi.get`: match, events, players, squads) on every change | **First to break.** N viewers × every ball = N full reads; Realtime checks RLS per subscriber per change. |
| Live tab list | `subscribeList` listens to **every** `matches` and `match_snapshots` change on the platform and reloads | Every open Live tab reloads on every ball anywhere. |
| Stream functions and webhook | A few calls per stream | Fine. |
| Sweep | 25 rows per run | Needs bigger, concurrent batches. |
| Playback privacy | Anyone with the URL can watch | Needs signed URLs. |
| Spend | No limits | Needs per-account minutes allowance, rate limits, kill switch. |

## Stage 1: up to ~100 concurrent streams (this delivery)

1. **Score fan-out over Realtime Broadcast** (`lib/live/matchFeedContract.ts`). Database triggers publish each `match_events` insert/delete, `match_snapshots` change and `matches` change **once** to a private per-match topic `match-feed:<matchId>`, authorised by the match's existing read rules (guests included where they may read today). Clients load the match once, then apply messages; a sequence gap or reconnect triggers one resync. The Live tab stops listening to every match and only follows the matches it shows. Behind `EXPO_PUBLIC_LIVE_BROADCAST` (off = today's path, unchanged).
2. **Signed playback** for TOURNAMENT and FOLLOWERS streams: `stream-playback` signs a short-lived token locally with a Cloudflare signing key (no Cloudflare call per viewer); recordings and live inputs of non-public streams require signed URLs. PUBLIC streams keep plain, CDN-cacheable URLs.
3. **Spend controls**: monthly minutes allowance per paying account (tournament owner, or the match creator for friendlies), returned on create and shown on the streaming phone; `stream-create` limited per user per hour; the sweep ends streams that run past the allowance plus grace.
4. **Moderation**: viewers can report a stream. Platform admins can end a stream and block further starts for the match until support clears the takedown. An ops view lists active streams, minutes and open reports.
5. **Operations**: the webhook records the last Cloudflare error code and time on the stream; the sweep handles larger batches concurrently.
6. **Testing**: cross-cutting tests for the feed, signing, allowance and RLS. The fan-out simulation exercises 100 viewer feeds for one match. The [device pilot](device-test-plan.md) covers the hosted services and about 10 Android models plus two iPhones on 4G.
7. **Release checklist** (store declarations, minors consent, takedown, terms): `docs/streaming/release-checklist.md`.

## Stage 2: 100 to ~1,000

CDN-cached score summary endpoint (2-5 s TTL) for lists and cards; bigger Supabase compute, pooled connections and a read replica; `match_events` partitioning and archiving; SRT ingest alongside RTMPS; score bar drawn into the video on the phone (native library change) so replays, clips and YouTube carry it; YouTube/Facebook simulcast via Cloudflare live outputs; highlights and clips (Live Instant Clipping); moderation queue and per-organiser trust levels.

## Stage 3: thousands of streams

Cost model first (at list prices roughly $1 per 1,000 delivered minutes and $5 per 1,000 stored minutes per month: verify): paid plans or sponsorship, enterprise pricing or a lower-level pipeline with our own CDN contract. Keep the provider adapter so a second provider can be added. Dedicated multi-region realtime fan-out service. Analytics warehouse. Multi-camera production, commentary audio, sponsor graphics.
