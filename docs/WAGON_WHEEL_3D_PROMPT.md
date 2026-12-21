# 3D wagon wheel — build prompt

Paste everything below the line into a new agent session to plan and build the feature end to end.

---

You are planning and then building a new SportStage stats feature: a 3D wagon wheel for individual batters (cricket). Work in C:\Users\H702182\Personal workspace\Wricket\mobile (Expo Router, strict TypeScript, offline-first SQLite scoring synced to Supabase, also exported to web). Follow mobile/AGENTS.md. Another agent (Codex) may share this checkout: check `git status` and recent file times before editing, and never commit or revert files you did not change.

## Product rules (decided by the owner — do not change them)
1. A wagon wheel shows where one batter's runs went.
2. Two venue levels:
   - Supported venue (a specific turf or ground we have modelled): the wagon wheel is drawn inside a 3D replica of that venue.
   - Non-supported venue: the wagon wheel is drawn on a generic 3D ground.
3. Two scopes:
   - Match-specific: one batter in one match (one innings, or both innings of a Test).
   - Individual: a batter's aggregate across matches (career, filterable).
4. The venue replica applies ONLY to match-specific wagon wheels at a supported venue. Individual/aggregate wagon wheels are always on the generic ground, because they mix venues.

## Facts already established (verify, don't re-derive from scratch)
- `Ball` in `lib/wricket/domain/types.ts` has no shot data (runs, extras, wicket, dismissal only). Shot capture is new.
- `Match.venue` is free text. `Tournament` has location, latitude, longitude, googlePlaceId and googleMapsUrl. `sport_competition_venues` exists for other sports, not cricket.
- Formats: BOX, TURF, TURF_TEST, T20, T10, ODI. Box and turf grounds are small and enclosed (nets/walls), which matters for the replicas and for what "boundary" means.
- No 3D library is installed. No wagon wheel exists anywhere.
- Feature switches follow two patterns already in the repo: server flags (`useSportFeatureFlag`, `sport_feature_flags`) and build switches (`EXPO_PUBLIC_…`, see `lib/wricket/tournament/auctionYodhaRelease.ts`).
- Database changes are new timestamped migrations with PGlite migration tests (see `lib/wricket/sync/quick-match-migration.test.ts`). Never edit applied migrations.

## Phase 0 — plan first, then stop
Write `docs/WAGON_WHEEL_3D_PLAN.md` and get the owner's approval before writing feature code. Before writing it, read the scoring flow (ball entry UI, `lib/wricket/domain/scoring*`, local DB + sync of balls), the player/match stats screens and the player model (find out whether batting hand is stored). The plan must cover every section below, list the options with a recommendation for each open decision, and end with the questions for the owner. Ask the owner those questions, at minimum:
- Shot capture: tap the landing point on a field diagram (precise) or pick one of 8–12 zones (fast)? Optional or prompted on every scoring shot? Also mark aerial vs ground?
- Who creates venue replicas: platform admins only, or organisers request and admins approve? Which 1–3 venues to model first?
- Box/turf cricket: how should net/wall hits and the local "boundary" rules be shown?
- Visibility: are wagon wheels public wherever the scorecard is public, or only to the player and organisers?
- Is share/export as an image needed in v1?

## Design to plan (with recommendations)

### 1. Shot data (scoring)
- Add optional shot fields to the ball, locally and in the cloud: a venue-independent landing position stored as polar coordinates from the striker's end (angle in degrees with a documented zero and direction, and distance as a fraction of the boundary in that direction, 0–1, with >1 meaning over the boundary), plus optional aerial/ground, an optional fielder, and the capture method (tap/zone).
- Store angles as seen from a right-handed batter and mirror them for left-handers at display time, or store them raw and record the batter's hand. Choose one, justify it, and make sure the data holds the batter's hand at the time of the ball.
- Shot capture must never slow scoring down: one tap or skip, works offline, takes part in undo/edit, idempotent sync, and fills in sensible defaults for 4s and 6s. Old balls without shot data stay valid, and their runs are counted as "position not recorded".
- Migration + sync changes + RLS review + migration tests.

### 2. Venue model
- New cricket venue entity: name, location (lat/lng, Google place ID), ground type (turf/box/stadium/open ground), `supported` flag, and geometry. Geometry is the boundary shape in metres relative to the pitch centre, the pitch bearing, and features (nets, walls, roof height, stands, sight screens, floodlights). It also points to a 3D asset: either a parametric description or an uploaded glTF in Supabase Storage, with a version.
- Link a match to a venue at match setup. Pre-fill it from the tournament's place ID or coordinates, and keep free-text venues working as non-supported.
- Rendering on a replica: turn the stored boundary fraction into metres using that venue's boundary distance at that angle. This is why the shot data must stay independent of the venue.

### 3. Venue replica pipeline (supported venues)
- v1 recommendation: a parametric generator that builds the replica from measurements (boundary polygon, pitch, nets/walls/roof, stands) into a lightweight 3D model. Optional hand-made glTF upload for flagship venues.
- An admin-only way to create, preview, validate and publish a venue version. Set a size budget (for example under 2 MB, compressed), levels of detail, and caching on device.
- Document exactly what measurements an organiser or admin needs to collect.

### 4. 3D rendering
- Evaluate @react-three/fiber + three on native (expo-gl) and web (WebGL). Check compatibility with the repo's Expo SDK, the new architecture and the React Compiler before choosing. Compare with Skia/SVG pseudo-3D and state the trade-offs.
- Generic ground: an oval field, pitch, 30-yard circle and boundary rope, with rough box/turf variants based on format.
- Shots drawn as arcs or lines from the striker to the landing point. Colour by runs (1/2/3, 4, 6, dot), with aerial shots as raised arcs. Instance them so 1,000+ shots stay smooth.
- Controls: rotate/zoom, camera presets (top-down, batter's view, bowler's view), tap a shot for its details (over.ball, bowler, runs). Filters: runs, aerial/ground, bowler, phase of innings, and innings.
- Fallbacks: a 2D top-down wagon wheel when WebGL/GL is unavailable, on low-end devices, or with reduced motion. An accessible text summary of runs by region (off side/leg side, regions with percentages) is always shown.
- Performance budget: first render within 1.5 s on a mid-range Android phone, 60 fps while orbiting, and no growing memory on mount/unmount.

### 5. Stats and screens
- Match-specific: an entry point from each batter's row in the scorecard and match insights. It uses the replica if the match venue is supported and published, otherwise the generic ground. Show which one is in use.
- Individual: an entry point from the player profile stats. Aggregate over the player's matches, with filters (tournament, format, date range, venue type). Always the generic ground.
- Domain aggregation lives in `lib/wricket/domain/` with unit tests. Cloud aggregation is done by a server query or RPC for career totals, so a device doesn't download every ball.
- Coverage indicator: "positions recorded for 34 of 41 scoring shots".

### 6. Switches and rollout
- Server flag `wagon_wheel` for the feature, plus a build switch for 3D rendering, so the web live site and the test link can differ (the same pattern as AuctionYodha).
- Phased delivery, each phase shippable and tested:
  - A: shot capture + data.
  - B: 2D and generic 3D wagon wheel, match-specific.
  - C: individual aggregate.
  - D: venue model + match-venue link.
  - E: replica pipeline + supported-venue rendering.
- No production migration, deployment or flag change without the owner's explicit go-ahead.

## Testing (every phase)
- Unit tests: coordinate conversion, handedness mirroring, boundary-fraction to metres per venue, aggregation and filters, and behaviour with missing data.
- Migration tests (PGlite) for the new columns and tables and the RLS rules.
- Scoring regression: shot capture with undo/edit, offline then sync, and duplicate-safe sync.
- Web e2e (Playwright) for capture and viewing. A native check on Android.
- Visual check: screenshots of the generic and replica views at 390 px and 1280 px, plus a performance measurement with 1,000 shots.
- Run `npm run build:check` before each commit. Note that the YouTube end-to-end test currently fails because it depends on the date; don't treat that as your regression.

## Deliverables
1. `docs/WAGON_WHEEL_3D_PLAN.md`, approved by the owner.
2. Code per phase, with scoped commits (imperative subjects), each with tests.
3. A short release note per phase: migrations, flags, how to verify, rollback.

Report progress per phase with screenshots. Ask before any irreversible or outward-facing step.
