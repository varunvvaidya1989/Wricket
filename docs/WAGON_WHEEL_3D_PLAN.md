# SportStage cricket · 3D wagon wheel

**Two-turf pilot · Design decisions delegated · 20 December 2026**

Reviewed against `mobile` at `bae72f9`. The owner delegated pilot design, implementation and review to a recurring Codex loop and authorised web previews and verified production web releases. The loop records its own decisions and evidence. The owner retains production database changes, flag changes, real venue publication and store releases. This authority applies only to this pilot.

## What a batter will see

Open **Wagon wheel** beside a batter's name. The headline gives their bat runs, the ground in use and how much of the innings was mapped. For example, **68 runs · 34 of 41 scoring shots positioned · 11 runs with position not recorded**. The diagram accounts for 57 runs. A batter can see, for example, “19 of 57 mapped runs through cover (33%)”. A list below it gives the same information without relying on colour, gestures or 3D.

| View | Deliveries | Ground |
| --- | --- | --- |
| Match at a supported venue | One batter, selected innings or both of that batter's Test innings | The published replica pinned to this match |
| Match elsewhere, free text or unpublished venue | Same selection | Generic oval, box or turf by format |
| Individual performance | One batter across eligible matches and selected filters | Always generic, even if a filter leaves one match at one supported venue |

Choose the scene by **scope first**, then the match's venue and version. Keep the choice separate from 2D versus 3D. A 2D view can use the replica's measured outline. Label the surface and mode, for example “Generic turf · 3D” or “Venue name · measured outline · 2D”. If a model fails, keep the counts visible and explain the fallback.

**Pilot decision · 20 December 2026.** The owner selected two turfs and will supply measurements for both. The names, playing areas and measurements are pending.

**Recommended first release path.** Start with optional field taps and private shot data. Prove capture, undo and sync before displaying a wheel. Ship a usable top-down view alongside the generic 3D scene. Add career summaries, venue linking and the two measured turf replicas in that order. Defer image export until visibility and attribution are settled.

## What the current app already does

| Area checked | Consequence for the design |
| --- | --- |
| [Scoring deck](../components/wricket/scoring/ScoringInputDeck.tsx), [score route](../app/wricket/match/%5Bid%5D/score.tsx), [delivery choices](../lib/wricket/domain/deliveryChoices.ts) | Numbers, gestures, extras, run-outs and declared runs converge on `recordBall` / `persistDelivery`. Undo removes the last delivery. History opens commentary. A position editor will be new. Declared runs can be 1–12 and the declared marker currently exists only in the UI. |
| [Ball and match types](../lib/wricket/domain/types.ts), [applyBall](../lib/wricket/domain/scoring.ts), [event conversion](../lib/wricket/domain/scoring/events.ts), [session restoration](../lib/wricket/app/scoring-session.ts) | A ball has bat runs, extras, dismissal fielders and strike rotation. It lacks shot and physical-end data. Keep the striker **before** rotation. The separate validation, reducer, replay and scorecard code must produce identical cricket results with or without a shot. |
| [Account](../app/account.tsx), [player API](../lib/supabase/playerProfileApi.ts), [team import](../lib/supabase/teamManagementApi.ts), [SQLite repository](../lib/wricket/db/repo.ts) | Hand exists. The account UI writes `Right-handed` / `Left-handed`, while some importers accept only `RIGHT` / `LEFT`. `getMatchXI` omits it. Quick Match players can have no profile details. |
| [Local schema](../lib/wricket/db/schema.ts), [transactions](../lib/wricket/db/scoringTransaction.ts), [scoring sync](../lib/supabase/cloudScoringApi.ts), [hydration](../lib/supabase/scoringHydration.ts) | SQLite schema is at v15. Native keeps a durable DB. Web uses an in-memory cache. The ordered outbox sends leased, sequenced commands. Cloud balls are `BALL_RECORDED` rows in `match_events`. Undo emits `BALL_CORRECTED` targeting the original client event ID. Hydration rebuilds active matches and returns early for terminal matches. |
| [Match setup](../app/wricket/match/new.tsx), [setup API](../lib/supabase/matchSetupApi.ts) | `Match.venue` is text. Tournament fixtures inherit location. Tournaments have coordinates, Google place ID and Maps URL. `sport_competition_venues` belongs to the separate competition system. Quick Match can skip the Teams step. |
| [Local scorecard](../app/wricket/match/%5Bid%5D/scorecard.tsx), [live match](../app/wricket/match/%5Bid%5D/live.tsx), [profile](../app/wricket/player/%5Bid%5D.tsx), [performance](../app/wricket/%28tabs%29/stats.tsx) | Both scorecard implementations need an entry. The live screen renders an Insights branch but its tab list and initial-tab parser omit Insights. Profile and batting stats use [personalStatsApi](../lib/supabase/personalStatsApi.ts), which currently reads event pages on the client. |

No existing wagon wheel or installed Three, Fiber, Expo GL, Skia or SVG renderer was found in the app or lockfile. The compatibility assessment below is based on source and package metadata. Device measurements belong to phase B.

## A · Record a shot without interrupting scoring

### Capture

- **Recommend a landing-point tap**, with eight labelled sectors as a keyboard and screen-reader alternative. A precise tap preserves distance and direction. A zone-only pad is faster on very small screens, but supplies only a sector centre and estimated depth. Twelve zones add precision at the cost of smaller targets. Store the method so estimates stay distinguishable.
- **Recommend optional capture.** Let the scorer open a compact field for the session. Tap once before pressing the usual run key or gesture. Entering the score directly skips position with zero extra actions. Keep the field outside the gesture pad and the run keys in reach. At 390 px use a single column with a collapsible field above the keypad. At 1280 px place them side by side. A prompt after every scoring shot could improve coverage, but adds attention and timing costs at wickets and over changes. If chosen, use a dismissible inline receipt bound to that ball, with the next score implicitly skipping it.
- Bind the pending mark to the innings, striker and pending delivery. Clear on cancel, player change, undo or successful commit. Retain it on a retry of the same failed save. Show the selection and a clear action. Keep next-batter, bowler, innings and match-end prompts authoritative. Pre-tapping also handles the winning ball.
- **Recommend optional flight and fielder.** A compact detail control offers ground, aerial or unknown, plus an optional fielding XI player. The receipt and authorised scoring history can add, move or clear a position while scoring is open. A shot edit changes only the annotation. Score corrections continue through undo and re-entry. Freeze edits at completion.
- Use the scorer's observed landing, fielding point or first enclosure contact. Flight curves are illustrative. With a direction but no depth, suggest 1.00 for an ordinary rope four and 1.05 plus aerial for an ordinary six. For zone singles, doubles, triples and dots, use a labelled representative depth, initially 0.60. A precise tap or explicit choice wins. Avoid these boundary defaults for declared runs, completed runs on a run-out and enclosure awards. **Never invent a direction** from runs. A skipped six is six unpositioned runs.

### Coordinates and delivery contract

**Recommend raw striker-relative angles with a hand snapshot.** A right-hand canonical angle stored at entry would make unknown hands ambiguous and could reflect a shot onto the wrong wall of an asymmetric ground. Save the observed direction once. Mirror only for hand-relative comparisons.

| Optional ball data | Contract |
| --- | --- |
| `angleDeg`, `boundaryFraction`, `method` | An all-or-none position. Origin is the striker's crease centre. Looking toward the bowler, straight is 0°, clockwise right is 90°, behind is 180°, left is 270°. Store finite angles in [0, 360). Fraction 0 is the origin, 1 the first boundary along that ray, >1 beyond it. Proposed input range 0–2, with an explicit over-rope margin. `TAP` or `ZONE`. |
| `handAtBall`, `strikerEnd` | `RIGHT`, `LEFT` or unknown, and physical end A, B or unknown. Snapshot before scoring even when position is skipped on an enabled delivery. Later profile edits must never reinterpret history. |
| `flight`, `fielderId`, `contact` | Nullable ground/aerial, independent fielding player ID, and optional net, wall, roof or rope contact. Validate the fielder against the bowling XI. Keep dismissal and assist IDs independent. |
| `estimatedDepth`, `declared`, `revision` | Preserve an estimated radius and the explicit declared-run context. Use a monotonically increasing annotation revision to protect edits. Missing metadata on prior balls is valid. |

Normalise both hand spellings at profile read/write, roster import, hydration and XI mapping. Offer a scorer override for this batter in this match, including a one-ball switch. If hand is unknown, preserve raw direction and show “side unknown”. An unknown hand or a point at the origin must not inflate off/leg totals.

For classification, use `(360 − angleDeg) mod 360` for left-handers and the original angle for right-handers. On this canonical view, 90° is off and 270° is leg. Use eight 45° sectors centred on the cardinal and diagonal rays, with half-open edges. Clockwise from straight, label them straight, cover, point, third, behind, fine leg, square leg and midwicket. Split off/leg by the exact ray and report straight or directly behind separately. Match geometry uses the raw angle. On a career ground show hand-normalised positions, explicitly labelled. Show unknown-hand positions in a separate raw-direction layer with their own count.

### Storage, sync and access

1. Extend `Ball` with an optional typed shot record. Carry it through `BallEvent`, `applyBall`, `DeliveryEvent` and `deliveryEventFromBall` without affecting scoring, replay or old serialisations. Add nullable SQLite fields to `balls` in the next available migration, with restart-safe column guards. Update insert, mapping, hydration and cache reset. Save ball, totals, session and outbox with `withScoringTransaction`. Use existing local-to-cloud player mapping.
2. **Recommend a private one-to-one cloud extension** keyed by `(match_id, client_event_id)` referencing the existing unique event key. Use typed columns and checks for the contract, a revision and editor. Putting shot data directly in event JSON is simpler, but today's [event append](../supabase/migrations/20260725135201_extend_scoring_event_commands.sql) copies payload into the last-event snapshot and [read policies](../supabase/migrations/20260730173042_make_tournaments_readable_to_all_users.sql) include signed-in readers. Keep coordinates out of commentary, broadcast, public snapshots, logs and guest statistics.
3. Add a versioned ball RPC with a separate optional shot argument. Reuse the existing append logic, lease, role, expected sequence and duplicate response. Pass only the ordinary score payload into the event log. Store the initial private record for a newly accepted delivery in the same transaction. Only send the separate argument to a backend that supports it. A retry after a lost response must never reset a later revision. Preserve the old RPC for existing clients. Validate annotations independently. An invalid optional mark yields a visible “position not recorded” receipt and preserves the score. A genuine transaction failure retries under the same ID.
4. For edits, enqueue a distinct annotation command in the existing ordered outbox with its own mutation ID, target, base revision and replacement or clear. Dispatch to a dedicated RPC after the ball and before queued closure. Lock and check match, current lease, target kind, innings, active status and revision. Deduplicate mutations and retain a revision on clear. A shot edit consumes no scoring sequence and creates no commentary or MVP event. Reconcile stale or rejected annotations visibly, without stalling later scores. Retry network failures in order. Apply the existing handover discard and reload rules to these commands.
5. On undo, remove the local mark with the ball. In cloud reads exclude corrected targets by **match and client ID**, even if an annotation still exists. Reject edits to reversed balls. Re-entry receives a new ID. On hydration join private rows by delivery ID, map the fielder and preserve pending local changes. Never requeue hydrated history. Page long histories and refresh annotations independently on focus or a version change. Fetch the full selected innings independently of the recent commentary page. Offline native survives a restart. On web show pending sync before navigation and test same-tab reconnect. Reloading an offline web page loses the current in-memory cache.
6. **Recommend player and organiser visibility for v1**, with the current authorised scorer able to capture and correct during scoring. Match organisers see their own matches. Career totals belong to the linked batter. The alternative is following the scorecard audience for each match, with a separately authorised career query across permitted matches only. The [shared match route](../app/match.tsx) currently requests sign-in, while guest tournament data has its own projection. A public link alone grants no extra access.

Use new timestamped migrations only. Keep private tables under RLS with direct client writes revoked. Expose narrow invoker RPCs backed by private functions with a pinned search path, explicit grants and server checks for account, active membership, match, batter and feature access. Reuse `app_private.can_manage_match` for scoring with the lease. Distinguish scorer from owner/admin for viewing. Resolve player ownership from verified links and profile ownership. Apply equivalent checks to cached data, scope it by account and clear private views on sign-out or revocation. Test direct URLs and RPC calls. [Supabase RLS](https://supabase.com/docs/guides/database/postgres/row-level-security) · [Database functions](https://supabase.com/docs/guides/database/functions)

## B · Match wheel and rendering

### Match experience and calculations

- Add an accessible action to each batter row in the local innings card and cloud `CompleteScorecard` / `BattingRow`. Expose the gated Insights tab, its initial route and a batter picker in live and completed views. Pass stable match, batter and innings IDs to a shared viewer. Keep selection when returning. Validate the same access on direct entry.
- Start on the tapped innings. For `TURF_TEST`, filter by batting team and batter participation, then order actual innings and offer first, second or both. Follow-ons can put the same team in consecutive innings. For other matches show one innings. Use SQLite for the active scorer's pending history and a scoped cloud query for spectators or terminal matches. Never concatenate two copies of the same delivery.
- Put coordinate conversion, grouping, filtering and coverage in pure modules under `lib/wricket/domain/`. Reuse [effective statistics balls](../lib/wricket/domain/statistics.ts). Count `runsBat > 0` for the original striker including no-ball bat runs, declared runs and completed bat runs on a run-out. Exclude penalty runs, adjustments, retirements, wides, byes and leg-byes. Offer recorded zero-bat, zero-extra deliveries as a separate dot layer. Dots never enter scoring-shot coverage.
- Apply runs, bowler, innings and phase filters before aggregation. Use the match's configured powerplay, then middle and the final fifth of scheduled overs, excluding overlap. For Tests offer early, middle and late thirds of the configured innings limit plus an over-range selector. Flight filters include “Unknown”. Show both the selected subset and overall coverage so filtering on a recorded attribute cannot disguise gaps.
- Display “Positions recorded for 34 of 41 scoring shots”, the unpositioned run total and estimated count. Regional percentages use **positioned bat runs**, with the denominator displayed. Include neutral and unknown buckets so totals reconcile. Use a clear empty state for no shots, no recorded positions or no filter matches. Preserve totals when a chart cannot be drawn.

### Renderer choice and platform checks

| Option | Trade-off and recommendation |
| --- | --- |
| React Three Fiber 9 + Three.js | **Preferred for 3D after an Android and web trial.** Real camera, depth, lighting, instancing and optional glTF. Adds native modules, a separate renderer, GPU memory and cleanup work. |
| Skia projected paths | Efficient custom drawing and useful for dense charts. A perspective version requires custom projection, depth ordering and picking. Adds another native dependency and a web runtime. Reserve for a measured 2D bottleneck. |
| SVG projected paths | **Preferred for capture and true top-down fallback.** A shared projection and grouped paths keep it small. Faking orbit and occlusion in SVG would make venue fidelity and hit testing expensive. |

The lockfile has Expo **54.0.36**, React and React DOM **19.1.0**, React Native **0.81.5**. [App config](../app.json) enables the New Architecture and React Compiler. Fiber 9.4.0's published peers admit React 19, RN ≥0.78, Expo ≥43, Expo GL ≥11 and Three ≥0.156. SDK 54 lists `expo-gl ~16.0.10`, `expo-asset ~12.0.13`, SVG 15.12.1 and Skia 2.2.12. Confirm the exact pinned Three/Fiber pair in a release-mode trial. [Fiber package](https://github.com/pmndrs/react-three-fiber/blob/v9.4.0/packages/fiber/package.json) · [Expo SDK 54 versions](https://github.com/expo/expo/blob/sdk-54/packages/expo/bundledNativeModules.json)

Use platform-specific, lazy viewers. Native uses `@react-three/fiber/native` with Expo GL and Asset in a rebuilt native app. Web uses Fiber's web entry and checks WebGL2 after mount. Keep GL imports out of server rendering, the score deck and the initial viewer-free bundle. Check Metro asset handling if packaging GLB. Expo supports the New Architecture for its SDK modules. Confirm actual instanced drawing, picking, resize, background/restore, context loss and unmount on hardware. Keep compiler optimisation enabled. Mutate renderer objects only in effects or frame callbacks. Isolate a demonstrated compiler incompatibility with a narrow, documented `"use no memo"` if needed. [Fiber installation](https://r3f.docs.pmnd.rs/getting-started/installation) · [Expo New Architecture](https://docs.expo.dev/guides/new-architecture/) · [Expo React Compiler](https://docs.expo.dev/guides/react-compiler/) · [Three WebGLRenderer](https://threejs.org/docs/pages/WebGLRenderer.html)

### Drawing and interaction

- Generic T10, T20 and ODI use a grass oval, rope, pitch, creases, stumps and a 30-yard guide formed by two 27.43 m semicircles joined by straights. BOX uses a compact enclosed rectangle. TURF and TURF_TEST use a longer netted footprint. Omit a guide that will not fit. Mixed careers default to the oval, single-format filters can choose the corresponding generic layout. [ICC field markings](https://www.icc-cricket.com/news/mens-odi-match-clause-28-the-fielder)
- Draw flat strokes for ground shots, raised arcs for aerial, and dashed lines for unknown flight. Use distinct run colours for 1, 2, 3, 4, 6, dot and other awards, with a labelled legend, endpoint shapes and exact values in the list. Instance shared strips or short segments and endpoint meshes by style, updating typed buffers on filter changes. Keep a delivery ID per instance. Batch SVG paths by style and use the same projected endpoints for picking. [Fiber performance](https://r3f.docs.pmnd.rs/advanced/scaling-performance) · [Three instancing](https://threejs.org/docs/pages/InstancedMesh.html)
- Rotate and zoom by drag, pinch or wheel scoped to the field. Provide labelled controls, reset, top-down, batter and bowler presets. Tap a line or marker for innings, over.ball, bowler, bat runs, extras and recorded attributes. Disambiguate overlaps with a selectable list. Use event ID for identity because illegal deliveries can repeat a ball number. Preserve vertical page scrolling outside the diagram.
- Keep the run-by-region text table, off/leg percentages, filter counts and a keyboard-accessible shot list available in both modes. Use the existing reduced-motion preference. Start in 2D for low-end hardware, reduced motion, disabled 3D or missing GL. Fall back automatically on render or context failure and offer a persistent 2D choice. If SVG also fails, keep the summary and list usable.
- **Performance acceptance.** On a named mid-range Android device in a release build, measure navigation to the first usable frame with 1,000 shots, targeting ≤1.5 s with bundled or cached assets. Report cold and warm timings plus network time separately. Target 60 fps during a 30-second orbit, reporting frame-time percentiles and dropped frames. Render on demand, simplify distant features, avoid shadows and stop when hidden. Across 20 mount/unmount cycles, verify a plateau after warm-up in JS heap, native memory and GPU resource counts. Dispose buffers, materials, textures, listeners and frame loops. Keep 2D available if the trial misses budget.

## C · Individual performance

Add **Career wagon wheel** beside the profile performance teaser and under Batting in Performance, including the My Wricket path. Carry across the selected period. Add tournament, format, date range and venue type alongside the shared filters. Keep standalone matches selectable. Until phase D supplies an authoritative venue type, use “Unknown” and the format filter. The scene resolver always returns a generic ground for this route.

**Recommend a server aggregation RPC** over eligible deliveries. A client-side event download grows with the entire career. A precomputed table adds invalidation work for corrections, permissions and identity linking. Start with the RPC and inspect its query plan on long careers. Index the active striker lookup and correction targets by match and event identity as needed.

Resolve the caller's linked player IDs using the same link-first, profile-fallback semantics as personal stats. For a selected player, verify permission server-side and avoid merging by name or contact. Use `eligibleCompletedMatch` semantics, excluding cancelled and no-result matches. Match the app's scheduled-date fallback to creation date and use explicit inclusive-start, exclusive-end date bounds in the selected timezone. Deduplicate by match and delivery before grouping. Imported summary-only scores have no ball denominator. Show them separately from coverage.

Return exact totals, coverage, region counts and compact grouped paths by direction, depth, runs and flight. Use bounded bins for large selections, label grouped paths and fetch a paginated list on tap to reach individual delivery details. Compute totals before visual grouping. Compare SQL with the pure domain results on shared fixtures. Cache the last authorised result by account and filters, show its timestamp offline and invalidate on changes to links, scores or shot revisions.

## D · Link matches to cricket venues

**Recommend dedicated cricket venues and immutable versions.** Free-text matching risks picking the wrong court. Reusing competition-specific court rows would couple cricket to another sport's lifecycle.

- Store stable venue ID, name, address, latitude/longitude pair, Google place ID, type (turf, box, stadium, open ground), supported flag and published version pointer. A complex may have multiple playing areas at one place ID. Keep each playable area identifiable. Store versioned geometry, generator or asset kind, storage path, checksum, size, version and publication state separately.
- Suggest the tournament's exact place ID first, then nearby coordinate candidates. Preselect only a unique confident match, show the playing area and allow confirmation or correction. Never assign a replica by text alone. Preserve text for legacy, unmatched and offline setup. Keep tournament location inheritance. Put the selector in match settings and review so Quick Match can still skip Teams.
- Add nullable venue and version references to cloud and local matches. Include them in setup drafts, fixture edits, local persistence, hydration, the client creation fingerprint and the server idempotency contract. Preserve the existing RPC for older clients. Pin the approved version at match start. Publishing a replacement affects future matches. Withdrawn or invalid versions fall back safely.
- Measure in metres from pitch centre. Let +Y point from end A to B and +X to the right when looking from A. Record the bearing of +Y clockwise from true north. Store both crease centres and a closed boundary polygon. For each innings record the opening striker end and whether the venue alternates ends per over or bowls from one end. Allow an override on end change. Persist the actual end per delivery. Strike rotation between batters alone cannot establish compass orientation.
- For a raw angle θ from end A use the unit ray `(sin θ, cos θ)` after converting to radians. Rotate the vector 180° for B. From the correct crease S find the nearest positive intersection distance D with the boundary. The plotted point is `S + direction × fraction × D`. For example, 0.75 of a 24 m ray is 18 m, while the same shot on a 60 m ray is 45 m. Use the inverse when capturing a tap. Test vertices, parallel edges, concavities and both ends. For a missing end, label the orientation as schematic and use a common reference end for those shots. Avoid claiming measured carry distance.
- **Recommend first contact for enclosed play.** Mark the relevant wall or net at the intersection, or a roof hit above its recorded footprint. Show the surface and actual awarded runs. A stadium-style rope assumption or simulated rebound could misrepresent local rules. Store local zone labels and agreed award descriptions with the match settings. The scorer's decision controls the score. Permit values beyond 1 for a ball actually clearing a boundary.

## E · Build and publish replicas

**Recommend organiser requests with admin-only creation and publication.** The owner will supply the initial measurements directly. Organiser requests would support future venues while keeping unreviewed geometry private.

### Two-turf pilot

Keep a separate survey, playing-area ID, geometry version and rule set for each turf, even if both share a location. Use the owner's names once supplied. Mockup venues and dimensions are fictional.

| Playing area | Identity and measurements | Local rules | Replica review |
| --- | --- | --- | --- |
| Turf 1 | Pending | Pending | Pending |
| Turf 2 | Pending | Pending | Pending |

Accept measurements in metres or feet with the unit indicated. Convert to metres before modelling. For a rectangular court, collect inside length and width, the distance between batting creases, and the offsets of both crease centres from the end and side boundaries. Label ends A and B with landmarks. Keep left and right fixed looking from A towards B. If the pitch is angled or the perimeter is irregular, include a dimensioned sketch. Mark estimates and unknowns separately. Photos and colours can follow after the geometry review.

For each turf, compare the measured boundary and crease positions with the 2D outline and 3D preview. Check known shots from each end used in play, including side nets, the far end and any roof zones. Switch between the two turfs with the same sample shots to verify that landing distances, surfaces and rules follow the selected court. Verify that career views still use a generic field.

### Survey sheet for each playing area

| Collect | Required detail |
| --- | --- |
| Identity | Venue and court name, address, place ID or map pin, survey date, measurer, measurement accuracy and permission for reference material |
| Pitch | Mark centre, A and B with recognisable end names, compass bearing, length and width, stumps and both crease coordinates, typical opening end and end-change practice |
| Boundary | Walk the playable perimeter in order. Record each vertex as X/Y metres, or measured bearing and radius from centre. Include all corners, changes of slope and recesses. Sample curved sections at least every 10° and more often at sharp changes. Record rope offsets and distinguish outer fencing. |
| Enclosure and rules | Each net or wall's endpoints, base/top heights, material, gates and gaps. Roof footprint, clearance at eaves and ridge. Mark each local scoring zone, its height bands, run awards, dead-ball or out rules and whether a rebound stays in play. |
| Landmarks | Stand footprints, heights, tiers and colours. Sight screen positions, dimensions and orientation. Floodlight base coordinates, pole heights and lamp direction. Take labelled reference photos from both creases and around the perimeter. Mark absent or unknown features. |

### Publication and storage

1. Use an admin-only draft editor and preview backed by server-side `app_private.is_platform_admin()` checks. An organiser may submit and view their own request. Restrict working assets and source photos to authorised participants. Record actor, version, review notes and publish time.
2. **Generate from parameters in v1.** A versioned generator builds the pitch, polygon, rope, enclosure and simple landmarks. A bespoke, self-contained glTF binary (GLB) is an optional later choice for a flagship venue. It requires artist time, alignment and validation. Always retain measured geometry as the authority for shot placement and 2D.
3. Validate finite metre units, simple closed perimeter, both creases inside, positive ray distances, plausible heights, feature bounds and alignment of both ends. Check compass and camera previews with known sample shots. Reject external GLB references, excessive textures or geometry, bad checksums and files outside budget. Preview on Android and web before approval.
4. Target **under 2 MB compressed per venue version** including textures. Use a low-detail shell with boundary and enclosure, a normal view with landmarks and a close detail level only where useful. Test proposed limits of 5k, 20k and 50k triangles respectively. Restrict draft writes with Storage policies. Serve approved assets by immutable version and hash. Publish by atomically switching the approved pointer. [Supabase Storage access control](https://supabase.com/docs/guides/storage/security/access-control)
5. Use an on-device file cache and browser cache keyed by venue, version, generator version and checksum. Verify downloads before replacing cached files. Evict least-recently-used assets above a proposed 30 MB, keeping the active scene. Never block scoring on downloads. Prefer a cached approved replica, then measured outline, then labelled generic fallback. Keep revocation separate from ordinary version replacement.

## Rollout, evidence and rollback

Add `wagon_wheel` to the key union and allowlist in [featureFlagEvaluation.ts](../lib/sports/platform/featureFlagEvaluation.ts). Use [useSportFeatureFlag](../hooks/useSportFeatureFlag.ts) for CRICKET and the account. Seed a disabled, zero-rollout server row. Check access on the server independently of UI visibility. For offline scoring, retain a bounded last-known grant for that account and active match, fail closed without a prior grant and recheck on reconnect. Disablement hides new capture and viewing, while preserving queued scores and annotations for safe reconciliation.

Follow the [AuctionYodha switch](../lib/wricket/tournament/auctionYodhaRelease.ts) with literal `process.env.EXPO_PUBLIC_ENABLE_WAGON_WHEEL_3D === 'true'`. Default off. With server access off, hide the whole feature and guard deep links. With server access on and the build switch off, offer capture and 2D. With both on, attempt 3D subject to capability and preference. Verify separate live and test exports. If a test must hide even 2D from live users, use a restricted server cohort or a separate test backend.

| Phase | Independently verifiable result | Rollback after approval |
| --- | --- | --- |
| A | SQLite upgrade, private annotation migration, disabled flag, scorer capture/edit, ordered retries, PGlite permissions and old-client parity | Disable capture, retain compatible reads and queued scoring |
| B | Authorised match query, local and live rows, Insights, both Test innings, fallback, 1,000-shot benchmark | Switch to 2D with a previous or rebuilt export, or disable the feature |
| C | Career RPC and indexes, identity and filter parity, bounded response, generic-only scene | Hide career entry and retain match access |
| D | Venue tables, setup links and fingerprints, Quick Match and tournament setup, free-text compatibility | Return to text setup and generic display, retain links |
| E | Validated admin pipeline, separate review of both pilot turfs, immutable assets, offline cache and fallback | Withdraw the affected version or restore the previous published pointer for new matches |

**Test every phase.** Run focused Vitest regressions and the full `npm run build:check` before each scoped, imperative commit. Inspect Git status and recent file times before edits. Stage only owned changes. Record the date-sensitive YouTube test separately only if reproduced on the same baseline, as described in [web hosting](web-hosting.md). Any new failure is investigated.

- **Domain and parity** — test angular wrap, mirrored pairs, unknown hand, origin, both ends and fractions below, at and beyond the boundary. Cover mixed and missing positions, extras, declared awards, follow-on, zero denominators, coverage and every filter. Compare local and SQL results.
- **Database and scoring** — follow the [Quick Match PGlite harness](../lib/wricket/sync/quick-match-migration.test.ts) for new migrations, constraints, grants, roles, disabled flags, cross-account denial, correction races and private payload leaks. Test SQLite fresh install, upgrade, interrupted migration, scoring with both input modes, skips, failed saves, edits, undo/re-entry, offline restart, duplicate acknowledgements, handover, hydration and terminal delivery. Verify storage policies against a local Supabase stack.
- **User acceptance** — Playwright at 390 px and 1280 px plus physical Android checks, including reduced motion, keyboard/screen reader, orientation, touch scrolling, GL failure and reconnect. Record capture screenshots in A. From B include generic 2D/3D, filters, empty states and measured 1,000-shot performance. Add career, venue setup and replica views as they ship. Compare a known asymmetric fixture from both ends in E.
- **Phase report** — include screenshots, device and timings, test outcomes, scoped commit, migration names, flags, verification steps and rollback in a short release note. Report gaps explicitly. Phase 0 is document review only.

## Decisions for the pilot loop and inputs from the owner

The loop can resolve items 1–4 and 7 and proceed with local development. Record the rationale for each choice. The owner supplies real-world details for items 5 and 6. Use clearly labelled synthetic fixtures until then.

1. **Capture.** Approve a single field tap with eight accessible zone choices, or prefer zone-only entry with 8 or 12 zones?
2. **Timing and flight.** Keep marking optional or prompt on every scoring shot? Include an optional aerial/ground toggle and fielder? I recommend optional capture and both optional details.
3. **Access.** Start with the batter and match organisers, plus the active scorer during scoring, or follow public scorecard visibility? I recommend private first, with career views limited to the batter.
4. **Venue workflow.** Can organisers request a replica for admin review, or should admins handle intake too? I recommend requests and admin-only publishing.
5. **Pilot details.** Two turfs confirmed. With each survey, please include the turf name, area or Maps link and court number if relevant.
6. **Local rules.** For each box or turf, what do side nets, back nets, walls, roof hits and rebounds award? Does bowling use one end or alternate? I recommend marking first contact and showing the scorer's award.
7. **Sharing.** Is image export required in v1? I recommend deferring it. If essential, use a permission-checked still with scope, filters and coverage, omitting private identifiers.
8. **Approval.** The loop reviews and approves each design decision within the delegated scope. Verify web releases against the active schema and current flags. A required production database change or store submission stays with the owner.
