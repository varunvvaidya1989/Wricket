# Badminton live video: requirements (v1)

Date: 2026-12-15. Owner: streaming lead. Research: [codebase](other-sports-research-codebase.md), [product](other-sports-research-product.md).

## Product decisions (product owner, 2026-12-15)

1. **Badminton first.** The design is general for the racquet sports (tennis, padel, table tennis, pickleball) but only CRICKET and BADMINTON may go live (`STREAMING_SPORTS` in `lib/streaming/contract.ts`). Adding a sport later is a constant change plus device tests.
2. **Audience includes guests.** Signed-out guests may watch PUBLIC badminton streams of PUBLIC competitions (with a headline score).
3. **Spoilers: delay the score to match the video.** While the video plays, the score bar *and* the point-by-point list are held back by the spoiler delay; a "Show live score" switch opts out.
4. **Optional 720p 60 fps.** `SMOOTH_60` (4 Mbps), opt-in, Wi-Fi only, racquet sports only, never auto-selected.

Everything stays behind `isLiveVideoEnabled()`. With the flag off the app behaves exactly as today.

## Shared contract (lead, done)

`lib/streaming/contract.ts`: `StreamSport` widened; `STREAMING_SPORTS`, `isStreamingSport`, `streamSportFromSportId`; `MatchStream.matchId` is the match in its own sport; `CreateStreamRequest.sport?` (default CRICKET); `streamVisibilitiesFor`; report reason `NOT_THIS_MATCH`; error `SPORT_NOT_AVAILABLE`; `SMOOTH_60` and `qualityProfilesFor`; `RacquetScoreSnapshot`.
`lib/streaming/streamApi.ts`: reads `sport_scoring_match_id`; `matchColumnFor(sport)`; `getForMatch(matchId, sport?)`, `subscribeToMatch(matchId, onChange, sport?)`.

## R1 Database (new migration `20261216090000_streaming_racquet_sports.sql`)

Applied migrations are never edited. The change is additive and safe for existing cricket rows.

- `match_id` becomes nullable; add `sport_scoring_match_id uuid references public.sport_scoring_matches(id) on delete cascade`; `check (num_nonnulls(match_id, sport_scoring_match_id) = 1)`.
- Replace the sport check (find its real name via `pg_constraint`, do not assume) with `sport in ('CRICKET','BADMINTON','TENNIS','PADEL','TABLE_TENNIS','PICKLEBALL')` and `(match_id is not null) = (sport = 'CRICKET')`. For racquet rows `sport` must equal the match's sport (`sport_scoring_matches.sport_id` upper-cased, `-`→`_`), enforced in the insert trigger.
- Partial unique index on `sport_scoring_match_id` with the same predicate as `match_streams_one_active_or_blocked_per_match`, plus a plain index for lookups. Grant `select (sport_scoring_match_id)` to `anon, authenticated`.
- `app_private.can_stream_sport_match(uuid)`: mirrors `can_score_sport_scoring_match` (competition managers, fixture officials, standalone creator) for the signed-in user; match not COMPLETED/ABANDONED is checked by stream-create, not here.
- `app_private.can_view_sport_match_stream(uuid ssm, text visibility)` (definer, executable by anon and authenticated):
  - anyone who may stream it;
  - `PUBLIC`: competition match whose competition is PUBLIC and published/live/completed/archived — **signed-out guests included**; for a signed-in user also any match they can read (`can_read_sport_scoring_match`);
  - `TOURNAMENT`: competition match → managers, officials, entrants' players/squad (the competition's non-public readers); friendly → creator and the match's players;
  - `FOLLOWERS`: never for racquet sports (refused at create; the function returns false).
- Read policy: replace `match_streams_read_audience` with a branch: cricket rows use `can_view_match_stream(match_id, visibility)` unchanged; racquet rows use the new function.
- Billing: `stream_billing_owner` stays; the insert trigger sets `billing_owner_id` for racquet rows to the competition's `owner_account_id`, or the match's `created_by` for a friendly. Add a sport variant of the billing-owner RPC used by stream-create (`get_stream_billing_owner_for_sport(p_ssm_id)`, service_role only). One shared monthly allowance per account across sports.
- Reports: allow `NOT_THIS_MATCH` in the `stream_reports` reason check; `can_report_match_stream` branches like the read policy.
- `app_private.stream_ops`: left joins so racquet streams appear; add the SSM id and sport match label columns at the end.
- Feed/broadcast triggers: no change (sport viewers keep `sportScoringApi.subscribe`).
- PGlite test beside the other migration tests covering every rule above, including: existing cricket rows untouched; exactly-one check; sport mismatch refused; one active stream per SSM; guest sees PUBLIC competition stream but not TOURNAMENT/friendly; friendly visible to creator and players only; stranger refused; billing owner for competition and friendly; reports; ops view lists both.

## R2 Edge Functions

- `stream-create`: accepts `sport` (default CRICKET). Refuses sports not in the server list `STREAMING_SPORTS` (mirror in `_shared/streaming/constants.mjs`) with `SPORT_NOT_AVAILABLE` (400). For racquet sports: load the SSM (`getSportMatch`), check the request sport matches it, refuse finished matches like cricket, check `can_stream_sport_match`, refuse `FOLLOWERS` and refuse `PUBLIC` for friendlies (`INVALID_REQUEST`, clear message), active/moderation lookups by `sport_scoring_match_id`, billing owner via the sport RPC, `noBillingOwner()` unchanged. Cloudflare meta name `sportstage-<sport>-match-<id>`.
- `loadAuthorisedStream` (credentials, end): racquet rows authorise with `can_stream_sport_match`; organisers/managers may end as in cricket.
- `toMatchStream`: `matchId` from whichever column is set.
- Webhook, sweep, playback, admin-end: unchanged unless a test shows otherwise (playback relies on the read policy).
- Tests for every new branch, and that cricket requests without `sport` behave exactly as before.

## R3 Viewer (player, score, entry points)

- `RacquetScoreBug` (`components/streaming/RacquetScoreBug.tsx`): props `{ score: RacquetScoreSnapshot; compact?: boolean }`. Two stacked rows: serve dot, name, completed game columns (FULL only), current points; context tag (GAME POINT / MATCH POINT / interval) and status. Readable at 320 px; accessible label.
- `useRacquetScoreSnapshot(matchId, sport, { guest })` (`lib/streaming/useRacquetScoreSnapshot.ts`) → `{ score?: RacquetScoreSnapshot; feedEvents?; error? }`. Signed in: `sportScoringApi.feed` + `replay` + `buildScoreboardView` / `buildRacketScorePresentation` (FULL). Guest: `sport_public_live_snapshots` (HEADLINE). Pure builder `buildRacquetScoreSnapshot` with tests; `key` changes when any shown value changes.
- Spoiler guard: make the hook generic over `{ key: string }`; cricket behaviour unchanged. On the sport watch tab, while video plays, the score bar and the point-by-point list show the guarded snapshot; "Show live score" switch opts out (per screen session). Undo/corrections are delayed too.
- `useMatchStream(matchId, sport?)` and `useLiveVideoMatchIds(ids, sport?)` take the sport (default CRICKET). `WatchLiveButton` takes a route/sport.
- Entry points: player on the `SportCloudMatchFeedScreen` watch tab (signed in); live badges on `SportStageLiveScreen` cards (ids mix cricket and SSM: look up per sport) and `SportMatchesScreen`.
- **Guest watch page**: `app/badminton/match/[id]/watch.tsx` (signed-out allowed) showing the player and HEADLINE score bar for a PUBLIC stream; "Sign in for the full scorecard" link. Guests reach it from the public Live list when a badminton match has a PUBLIC live stream. If the stream is not visible, a neutral "No live video" message (no existence leak).
- Report sheet offers `NOT_THIS_MATCH` ("Not this match") for racquet streams.
- Only BADMINTON shows video UI (`isStreamingSport`); other racquet sports show nothing.

## R4 Publisher (streaming phone)

- Go live entry in `SportCloudLiveScoreScreen` "Match controls" (hidden in `mode=view`, hidden when not a streaming sport or the flag is off), route `app/badminton/match/[id]/stream.tsx`.
- `GoLiveScreen` takes `sport` and works for SSM matches: no cricket local repo for racquet sports (audience default is always TOURNAMENT, for juniors and consent, as for cricket tournament matches; a PUBLIC competition may pick PUBLIC; a friendly is TOURNAMENT only, from `streamVisibilitiesFor`); overlay `RacquetScoreBug` with `useRacquetScoreSnapshot`; sport-neutral copy ("Point this phone at the court"); badminton framing tips (landscape, tripod, raised 2–3 m behind the baseline, whole court in frame, no digital zoom); back navigation to the badminton score screen.
- Quality: `qualityProfilesFor(sport)`; `SMOOTH_60` is opt-in, offered only on Wi-Fi, with a short note about heat and upload; automatic downgrade from SMOOTH_60 goes to STANDARD; nothing ever auto-selects SMOOTH_60. Cricket profiles unchanged.
- Server row follow uses `subscribeToMatch(matchId, check, sport)`.

## R5 Tests, review, release

- Tester: cross-cutting tests (contract, migration RLS matrix incl. guests, create/credentials/end for badminton, cricket regression, spoiler guard for rapid rally updates, quality selection), device test plan rows for badminton, full `npm run build:check`.
- Reviewer: security/correctness review of the combined change.
- Release (needs product-owner go-ahead): apply the migration, deploy stream-create/credentials/end, streaming-profile build, device test. Production app keeps live video off.

## Release order (review finding)

Every `stream-*` function and flag-on app build selects `sport_scoring_match_id`. Apply `20261216090000_streaming_racquet_sports.sql` **first**, then deploy **all seven** stream functions (create, credentials, end, playback, webhook, sweep, admin-end), then ship flag-on builds. Shipping a function or a flag-on build first breaks every stream query, cricket included.

## Known limitations (v1)

- The rally history tab and the "Score updated" time are not delayed; only the watch tab (score bar, score panel, recent rallies) follows the video.
- The Smooth 60 Wi-Fi check before going live is the streamer's confirmation; during the stream a switch to mobile data steps down to Standard. Smooth 60 is hidden on iOS until an iPhone device test passes.
- As for cricket: a PUBLIC stream URL keeps working for someone who already has it after the competition becomes private; deleting a match while live leaves the provider input running until the sweep or provider ends it.

## Out of scope for v1

Table tennis, pickleball, padel, tennis going live; FOLLOWERS for racquet sports; a fixture-level (team tie) stream; a sport Broadcast feed; elapsed-time clock; auto-ending a stream when the match completes.
