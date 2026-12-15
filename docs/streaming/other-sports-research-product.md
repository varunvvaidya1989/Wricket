# Live video for non-cricket sports: product research

Status: research input for requirements (15 December 2026). Nothing here is decided.
Author: product research agent, SportStage live video team.

## 0. Scope: which sports this covers

SportStage supports five non-cricket sports, all racquet or paddle sports in singles and doubles ([roadmap](../non-cricket-sports-implementation-roadmap.md), `lib/sports/scoring/configs.ts`):

| Sport | Scoring hierarchy in SportStage | Serve model | Special rules tracked |
|---|---|---|---|
| Tennis | point → game (15/30/40/Ad) → set to 6 (tie-break at 6-6) → best of 3 sets | alternate per game, rotating in tie-break | no-ad (option) |
| Padel | same as tennis | same as tennis | golden point (option) |
| Badminton | rally point → game to 21, win by 2, cap 30 → best of 3 | winner serves next | none beyond cap |
| Table tennis | point → game to 11, win by 2 → best of 3 (configurable) | 2 serves each, 1 each from 10-10 | change ends at 5 in the deciding game |
| Pickleball | point → game to 11 (configurable), win by 2 → best of 3 | side-out with server number 1/2, or rally scoring (option) | none |

Team ties (3 to 5 rubbers between club squads) exist on top of individual matches.

Football, basketball, kabaddi, volleyball, hockey and squash are **not supported** (squash resolves as `UNSUPPORTED` in `matchFeedAccess`). No time-based or goal-based sport exists, so this document does not cover them beyond one note in §7.

**Where live video stands today:** streaming is cricket only. `StreamSport = 'CRICKET'` (`lib/streaming/contract.ts`), and `StreamScoreBug` and `GoLiveScreen` are cricket-shaped. The lightweight plan put "racquet sports" in Phase 3 ([plan §11](../lightweight-live-streaming-plan.md)). What the five sports have in common makes this tractable: **one score bug design and one filming guide cover all five sports, with small variations.**

### What SportStage's scoring data does and does not give a video overlay

Available live from `buildScoreboardView` (`lib/sports/scoring/viewModel.ts`) and the cloud event log:
- side names (players or pairs), sets or games won, completed set or game scores, current game score with tennis notation, a tie-break flag, winner;
- the serving side, plus server number (pickleball) and service court (left/right) where the sport defines them;
- a per-point detail (ace, winner, smash winner, unforced error, double fault and so on, `pointDetails.ts`), when the scorer enters it;
- rule effects such as `SWITCH_ENDS` (table tennis deciding game);
- the `createdAt` of each point event, so **elapsed match time and time between points can be derived**.

Not tracked (flag for requirements):
- **No match clock or game clock.** None of these sports uses a running clock on TV. An "elapsed time" display would come from the first point's timestamp. That is optional, and the time is the scorer's tap time, not the true time.
- **No breaks, timeouts or pauses** (intervals at 11 in badminton, set breaks and changeovers in tennis, medical timeouts, pickleball timeouts, table tennis 1-minute timeout). The only way to infer them is a gap between points.
- **No game point, set point or match point state.** It can be derived from the score and rules without new data.
- **No let, challenge or review events, and no rally length or shot speed.**
- **No player seeds, nationality or flags.** Club or team names exist for team ties.

## 1. Score bug conventions and the SportStage minimum

### Broadcast conventions (all five sports share one layout)

Racquet sports on TV use a **two-row stacked score bug**, usually top-left (tennis, padel) or bottom-left (badminton, table tennis, pickleball). It has one row per side:

`[serve dot] NAME / PAIR | completed sets or games | current game score`

- **Tennis and padel** (ATP/WTA, Premier Padel): a set-score column for each set (current set highlighted), current point score (0/15/30/40/AD), a serve indicator (dot or ball icon) beside the server, and "TIE-BREAK" or "GOLDEN POINT" labels when they apply. Doubles shows both surnames per row. Seeds and flags are common but optional.
- **Badminton** (BWF): games won or completed game scores, current rally score (0 to 30), a shuttle icon by the server. In doubles the serving player is often highlighted. The service court is not usually shown.
- **Table tennis** (WTT): games won and current points. The serve indicator matters because serve alternates every 2 points. Timeouts used are often shown.
- **Pickleball** (PPA/MLP): current score in the spoken "4-2-1" style (server's score, receiver's score, server number) on side-out scoring, or plain points on rally scoring. Games won and a serve indicator.
- **Moments called out on screen** across all five: "SET POINT", "MATCH POINT", "GAME POINT" or "CHAMPIONSHIP POINT" tags, "TIE-BREAK", "DEUCE", "CHANGE OF ENDS", and a short stats panel at set or game end (aces, points won, unforced errors).

### SportStage minimum for v1 (all from existing data)

| Element | Source | Notes |
|---|---|---|
| Side names (short, 12-14 characters max per player; doubles as "Surname / Surname") | match participants | Need a short-name rule; doubles names are long on a phone-width bar. |
| Completed sets or games (columns) | `rounds` | Tennis and padel can reach 3 columns. Badminton, table tennis and pickleball show games. |
| Current game score | `currentScore` (tennis notation for tennis and padel) | Use tabular numerals. |
| Serve indicator | `isServing` | Required for every sport, because viewers rely on it heavily. |
| Server number (pickleball) | `serviceDetail` | Show as the third number, "4-2-**1**". |
| Tie-break or golden-point label | `currentUnitLabel`, options | Small tag. |
| Game, set or match point tag | derived from score and rules | Small new derivation, high value. |
| Team tie context (for example "Rubber 2 · Club A 1-0 Club B") | team tie data | Optional second strip. |

Recommendation: build a generic `RacquetScoreBug` driven by `ScoreboardView`, separate from the cricket bug, and keep the same spoiler guard hook (`useSpoilerGuardedSnapshot`). Use the bottom-left stacked layout. It must stay readable at phone-width portrait (two rows of roughly 34 px). Exclude from v1: elapsed clock (optional later), timeouts, stats panels.

## 2. Filming with one phone

| | Badminton | Table tennis | Tennis | Padel | Pickleball |
|---|---|---|---|---|---|
| Playing area | 13.4 × 6.1 m, indoor | table 2.74 m, play area ~14 × 7 m, indoor | 23.8 × 11 m (doubles), mostly outdoor | 20 × 10 m inside glass | 13.4 × 6.1 m |
| Best single position | Behind one baseline, centred, raised 2-3 m (gallery, chair on a stand, tripod) | Side-on at the net line, 3-5 m back, raised; or end-on raised high | Behind the baseline on the centre mark, lens above the back-fence crowd, as high as possible | Behind the back glass, centred, about 3 m high (below 2 m you film reflections) | Behind the baseline, centred, 2-3 m high |
| Framing | Whole court plus about 2 m above the net for high clears | Table plus both players' movement area | Whole court; the far baseline is small on a phone | Whole court plus headroom above the mesh for lobs and play outside the court | Whole court |
| Zoom | None or slight optical (1x-2x); never digital | Slight optical zoom from distance | 1x wide; ultra-wide if the phone is close | 1x or ultra-wide (0.5x) because the area is small behind the glass | 1x |
| Orientation | Landscape (all sports; the current publisher already locks landscape) | Landscape | Landscape | Landscape | Landscape |

Sources: [VISU tennis](https://visu.network/blog/how-to-record-your-tennis-match/), [VISU padel](https://visu.network/blog/best-camera-angle-for-padel/), [VISU beach tennis](https://visu.network/blog/how-to-record-your-beach-tennis-match/), [BallerCam sideline checklist](https://ballercam.com/blogs/posts/the-sideline-filming-checklist-lens-height-stabilization-audio) (elevation 2-3 m; low cameras lose the far side behind the net). No badminton-specific guide was found, so the badminton row extrapolates from tennis and beach tennis. Broadcast table tennis uses a high camera (about 9 m above the table) and has moved away from side-on as the main angle ([SVG Europe on the ITTF World Cup](https://www.svgeurope.org/blog/headlines/vnprod-captures-the-intensity-of-the-game-at-the-2018-ittf-mens-world-cup/), [SVG Europe on IMG/WTT](https://www.svgeurope.org/blog/headlines/fanatical-fans-img-on-bringing-the-world-of-table-tennis-to-a-new-global-audience-for-wtt/)). A grassroots phone cannot get that height, so a raised side-on view is the practical choice.

**Requirement implications**
- The Go-live flow needs a **sport-specific framing tip** (one illustration per sport: "behind the baseline, raised, whole court in view"). Cricket guidance (behind the bowler's arm) does not transfer.
- A **tripod or mount is effectively required.** These are long static shots. Handheld footage is unwatchable over a 45-90 minute match.
- **Lock exposure and focus** if the publisher library allows it. Indoor halls flicker under LED or sodium lighting at 50 Hz in India and Europe, and fast-moving shuttles cause autofocus to hunt. Check anti-flicker support in RootEncoder and HaishinKit.
- Indoor venues give **reliable power but weak cellular signal** (metal roofs). Wi-Fi availability matters more than for cricket.

### Resolution, frame rate and bitrate

Current profiles (`lib/streaming/contract.ts`): Standard 720p30 at 2.5 Mbps (1.5-3.5), Data saver 480p30 at 1.2 Mbps, Emergency 360p25 at 0.6 Mbps, **4 s keyframes**.

- **The ball or shuttle is tiny and very fast.** A badminton shuttle leaves the racquet at over 300 km/h and slows sharply. Table tennis balls are 40 mm wide. At 30 fps a smash covers metres between frames and shows as a blur or vanishes. That is acceptable for following the rally (players' movement tells the story), but 60 fps is clearly better for badminton and table tennis. Tennis, padel and pickleball are fine at 30 fps for grassroots viewers.
- **Bitrate at 720p60.** YouTube recommends 3-8 Mbps (H.264) for 720p at both 30 and 60 fps, and 5-14 Mbps for 1080p30 ([YouTube encoder settings](https://support.google.com/youtube/answer/2853702)). Cloudflare says to stay well under 12 Mbps, with a higher bitrate for high-motion, high-frame-rate content ([Cloudflare Stream live](https://developers.cloudflare.com/stream/stream-live/start-stream-live/)). Our Standard 2.5 Mbps is already at the low end for high motion at 30 fps. A static, wide court shot compresses well, but fast play over a uniform floor still shows blocking at 2.5 Mbps.
- **Recommendation:** keep 720p as the ceiling (cost lever, and fine on phones). Add an optional **"Standard 60 fps" profile (720p60, about 4 Mbps, range 2.5-5)** for badminton and table tennis on Wi-Fi only, chosen by the upload test. Do not add 1080p for v1: the far court is small but not unreadable at 720p, and 1080p roughly doubles uplink and heat. Delivered minutes cost the same at any resolution on Cloudflare, but viewer data use goes up.
- **Keyframes:** 4 s is within Cloudflare's 2-8 s range, but YouTube says 2 s and no more than 4 s. Moving to 2 s helps latency (§3) and simulcast later.
- 60 fps raises phone heat and battery use. The device pilot should cover a 60-minute indoor 60 fps run before this is offered.

## 3. Latency and the spoiler problem

All five sports are **point-by-point**. A score change happens every 5-30 seconds (badminton and table tennis rallies are often 3-10 s, tennis points 5-15 s plus 20-25 s between points). That makes the spoiler problem **far worse than in cricket**, where a ball is bowled every ~30-40 s:

- With HLS delay at around 8 s (`DEFAULT_SPOILER_DELAY_MS`), an unguarded overlay would show the point result **before the rally ends on video, on almost every rally.** The spoiler guard is mandatory for these sports, including for the panels below the video. In cricket, the plan allows those panels to stay "Live data" and instant; here the point-by-point list below the video would spoil every rally. Recommendation: when video is playing, delay the whole match feed (or collapse it) by the same delay. Otherwise, show it only when the video is paused or closed.
- Scorer tap lag: the scorer taps 1-3 s after the rally ends, so a guarded overlay shows the score update a little after the point ends on video. That is fine and matches TV. Note the reverse risk: if the delay estimate is **too short**, the score changes mid-rally. Err long (delay + 1 s).
- The spoiler guard's correctness depends on measuring delay per viewer (`EXT-X-PROGRAM-DATE-TIME`). Because events here are so frequent, fixed-delay calibration is less acceptable than for cricket.
- **Latency need by sport:** for viewers watching remotely, a few seconds is fine for every sport *as long as the overlay is guarded*. Near-instant (WebRTC, [low-latency plan](low-latency-plan.md)) matters mainly for **people at the venue** (parents in the gallery watching a second court, coaches) and for team ties where several courts play at once. That is a nice-to-have, not launch-critical. Recordings (replay of a match) are more valuable for these sports' player analytics (`docs/racquet-player-analytics.md`), which argues for **Standard (HLS, recorded) as the default**.
- Undo is common in racquet scoring (a mis-tapped winner). The guard must also delay undos so the overlay does not flicker.

## 4. Consent and safety beyond cricket

- **Minors are more common and younger.** Badminton and table tennis academies, junior circuits and school tournaments regularly have players aged 8-14. Apply the release checklist's junior rule (tournament-only visibility, organiser can forbid public streams) and consider **defaulting to tournament-only for any match where a player's age band is junior**, if age is known.
- **Clothing and camera angle.** Raised, behind-the-baseline wide shots are appropriate. Close-up zoom on individual players (especially minors in sports kit) should not be encouraged. The framing tips should say "whole court, no close-ups".
- **Indoor venues are private property.** Academies, clubs, schools and multi-court halls often have filming rules or ban filming. Add a confirmation: "I have the venue's permission to stream". A multi-court hall camera also captures **other courts' players**, who have not consented. Framing guidance should keep the shot on one court, and the consent text should mention bystanders.
- **Audio.** Indoor halls carry coach and parent chatter clearly. Offer a **mute microphone** option at go-live (some academies forbid recording coaching).
- **Sanctioned events.** Events sanctioned by a federation (BWF/BAI state ranking, ITF/AITA tennis, WTT/TTFI) may control broadcast rights. Organisers of such events must confirm they hold the rights. Product should decide whether to block streaming when a tournament is marked as sanctioned.
- Changing-room or corridor areas are close to courts in small halls. Stream-end must be prominent, and an auto-stop when the match completes (optional) reduces stray footage.

## 5. Sport-specific viewer expectations

| Moment | Sports | What viewers expect | Data today |
|---|---|---|---|
| Game, set or match point | All | Tag on the bug | Derivable |
| Tie-break or golden point | Tennis, padel | Label and score style switch (points 1,2,3 not 15/30) | Yes |
| Deuce, Advantage | Tennis, padel (not golden point) | "DEUCE" or "AD" | Yes (notation) |
| Interval at 11, between games | Badminton (60 s at 11, 120 s between games) | "Interval" card; viewers hold on | No: could show "Game 1 to X" card at game end |
| Change of ends | Tennis (odd games), table tennis (each game, and at 5 in the deciding game), badminton (each game, and at 11 in the deciding game), pickleball (each game, and at 6 in the deciding game) | Players walk around; the camera view flips sides. **The bug must keep names tied to the score, not the screen side.** | Partly (table tennis effect only) |
| Set or game end summary | All | Panel: set score, duration, aces or winners if recorded | Score yes; stats only if point details are entered |
| Timeouts or medical breaks | Table tennis, pickleball, tennis | "Timeout" label | No |
| Replay of big rallies | All | Instant replay or clips | No (clips are a stage 2 item) |
| Team tie | All | Tie score and which rubber is live; a jump to another court's stream | Tie data yes; multi-stream per tie not designed |
| Match end | All | Winner card, final score, link to the scorecard | Yes |

The table tennis end switch is a rule effect already. Change of ends for the other sports is a gap: the scoring rules do not emit it, but the overlay doesn't need it in v1.

## 6. Prioritised launch order

1. **Badminton (first).** It is the most-played racquet sport in India (the core market), indoor (stable lighting, power, Wi-Fi often available, and weather never stops play), on a compact court that fits one phone's frame from a raised baseline spot, with simple scoring (two numbers per game). Junior-heavy, so it is also the best test of the consent defaults. Needs: generic racquet bug, framing tip, spoiler guard on the whole feed. 60 fps is a strong nice-to-have.
2. **Table tennis (with or just after badminton).** Indoor, small area, easiest to frame, many club and corporate leagues. Hardest on motion (small fast ball), so the 720p60 profile matters most. Multi-table halls raise bystander and consent issues.
3. **Pickleball.** Fast-growing, compact court, outdoor or indoor; scoring display needs the server number. Low effort once the bug exists.
4. **Padel.** Small but growing in India; the fixed glass court makes framing very consistent (behind the glass at 3 m). Shares the tennis notation. Reflections and wiring the phone up at height are the main hurdles.
5. **Tennis (last).** The largest court is hardest for one phone (the far player is small at 720p), it is mostly outdoor (sun, heat, weak signal), and matches are long (cost and battery). Display is well understood and shares padel's bug.

Because all five share one bug and one flow, the realistic plan is **build once, enable per sport with the existing per-sport feature flags**, in the order above, after a pilot at one badminton venue and one table tennis venue.

Engineering prerequisites (for the lead): widen `StreamSport` and the `match_streams.sport` constraint; point the Go-live entry at the sport cloud match pages (`SportCloudMatchFeedScreen`); add the racquet score bug and its snapshot or accessibility label; delay the match feed under the spoiler guard; add per-sport tip copy; optional 720p60 profile; consider 2 s keyframes; and add racquet rows to the device test plan (indoor LED hall, 60-minute run, change of ends, undo during a rally).

## 7. Not in scope but worth noting

If a clock-based team sport (football, kabaddi, basketball, volleyball) is ever added, its score bug needs a **running match clock and period**. SportStage has no clock model today, and syncing a clock to delayed video is a separate problem: the clock must run on the delayed timeline. Volleyball (rally to 25, sets) would fit the racquet model and bug. The others would need new scoring domains first.

## 8. Open questions for the product owner

1. Launch order: agree badminton first, then table tennis? Is a joint pilot (one badminton academy, one TT club) acceptable?
2. Should video for racquet sports launch on Standard (recorded, a few seconds delay) only, with Instant (WebRTC) deferred?
3. When video is playing, may we delay or hide the point-by-point feed below it to avoid spoilers, or must live data stay instant?
4. Offer a 720p60 profile for badminton and table tennis (higher uplink, heat), or stay at 720p30 everywhere for v1?
5. Do we know players' ages or junior status in tournaments? If yes, should junior matches be forced to tournament-only visibility?
6. Add "I have the venue's permission" and "bystanders on other courts" to the consent step? Block streaming for federation-sanctioned events unless the organiser confirms rights?
7. Default the microphone to on or off for indoor venues?
8. Team ties: one stream per rubber (court), or one stream per tie that moves between courts? Should viewers switch between courts?
9. Should the scorer be able to mark breaks, timeouts and change of ends (new scoring events), or is an inferred "between points" state enough?
10. Is an elapsed match time on the bug wanted (derived from scorer tap times, so approximate)?
11. One-person streaming and scoring: is a compact racquet scoring strip over the camera (two big "Point A / Point B" buttons) in scope? It is far easier for racquet sports than for cricket.
12. Auto-end the stream a few minutes after the match completes?

## Sources

- In repo: `docs/non-cricket-sports-implementation-roadmap.md`, `lib/sports/scoring/{configs,viewModel,pointDetails,cloudEvents}.ts`, `lib/streaming/{contract,spoilerGuard}.ts`, `components/streaming/StreamScoreBug.tsx`, `components/streaming/publisher/GoLiveScreen.tsx`, `docs/lightweight-live-streaming-plan.md`, `docs/streaming/{scaling-plan,low-latency-plan,device-test-plan,release-checklist}.md`.
- Filming: [VISU: tennis](https://visu.network/blog/how-to-record-your-tennis-match/), [VISU: padel](https://visu.network/blog/best-camera-angle-for-padel/), [VISU: beach tennis](https://visu.network/blog/how-to-record-your-beach-tennis-match/), [BallerCam sideline checklist](https://ballercam.com/blogs/posts/the-sideline-filming-checklist-lens-height-stabilization-audio), [SVG Europe: ITTF World Cup production](https://www.svgeurope.org/blog/headlines/vnprod-captures-the-intensity-of-the-game-at-the-2018-ittf-mens-world-cup/), [SVG Europe: IMG/WTT](https://www.svgeurope.org/blog/headlines/fanatical-fans-img-on-bringing-the-world-of-table-tennis-to-a-new-global-audience-for-wtt/).
- Encoding: [YouTube live encoder settings](https://support.google.com/youtube/answer/2853702), [Cloudflare Stream: start a live stream](https://developers.cloudflare.com/stream/stream-live/start-stream-live/), [Cloudflare Stream live troubleshooting (keyframes 2-8 s)](https://developers.cloudflare.com/stream/stream-live/troubleshooting/).
- Score bug conventions are based on common practice in ATP/WTA, BWF, WTT, Premier Padel and PPA broadcasts (general knowledge, not a cited spec). Shuttle speed is a widely reported figure; verify it if quoted externally.
