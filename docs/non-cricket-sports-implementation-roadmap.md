# Non-Cricket Sports Implementation Roadmap

Last updated: 2026-12-26

## Release status: hidden

Since 2026-12-23 every non-cricket sport is hidden from released builds while
the product is finished. `EXPO_PUBLIC_ENABLE_NON_CRICKET_SPORTS` controls it at
build time and is off unless exactly `true`. EAS `production` and `preview` set
it to `false`; `development`, `streaming` and `e2e` keep it on. Server data and
members' saved sports are kept while hidden.

## Subsequent UX rollout

The completed domain phases below remain complete. The rest-of-app UX revamp
has started separately: UX 1 through UX 4 are implemented and web-validated in the uncommitted
working tree. Its roadmap status remains `IN PROGRESS` until committed. Scope, acceptance criteria and
dated evidence are tracked in [Rest of SportStage UX implementation](rest-of-app-revamp-implementation.md).

This document is the implementation source of truth for Tennis, Badminton,
Padel, Table Tennis, Pickleball, and future non-cricket sports in SportStage.
Cricket remains on its existing domain and database model.

## Status legend

- `COMPLETE`: implemented, migrated where necessary, tested, and committed.
- `IN PROGRESS`: implementation has started but acceptance criteria are not all met.
- `BLOCKED`: work cannot continue until the recorded dependency is resolved.
- `PENDING`: approved scope that has not been started.

Status is changed to `COMPLETE` only after the phase acceptance criteria pass.
Every completed phase must add an entry to the implementation log with its date,
commit, migrations, tests, and any deferred work.

## Approved product decisions

- Every player is a SportStage account; guest or free-text player identities are
  not permitted in persisted clubs, teams, squads, leagues, or matches.
- A person has one basic account. Owner, organizer, captain, and match-official
  capabilities come from contextual access assignments, not global admin,
  power-user, or scorer account types.
- A tournament is entered by team squads. A league is entered by individual
  players.
- All current and future non-cricket sports support singles and doubles.
- SportStage suggests a draw, which the organiser can rearrange before confirming
  it (approved 2026-12-24, replacing the earlier manual-only decision). Owners can
  still add fixtures by hand.
- Only a competition owner or an assigned match official can score a match.
- Guests can view a limited public live snapshot without an account. Detailed
  scorecards, insights, follows, and cross-sport player statistics require a
  SportStage account.
- A separate public SportStage landing page surfaces live tournaments and
  matches across sports. Signed-in users can enter each sport app for details.
- Team racquet and padel competitions may consist of three to five individual
  singles/doubles rubbers. The club squad winning the required majority wins
  the overall team tie.
- The default individual rubber is best of three games unless a sport-specific
  ruleset explicitly overrides it.

## Phase 1 — Platform foundation

Status: `COMPLETE`

Objective: establish safe shared foundations without changing the cricket
domain or prematurely enabling unfinished cloud features.

Delivered:

- Independent routes and shared three-tab shells for Tennis, Badminton, Padel,
  Table Tennis, and Pickleball.
- Shared singles/doubles scoring engine, sport rule configurations, score views,
  match setup, local competition views, profile drawer, and sign-out access.
- Sport catalog activation and account access for the five initial sports.
- Separate cloud tables for feature flags, clubs, reusable teams, contextual
  access, competitions, stages, entries, tournament squads, squad members,
  league players, and append-only audit history.
- Strict tournament-squad versus league-player entry separation.
- Account-backed participant, same-sport, accepted club membership, reusable
  team membership, and one-squad-per-division database invariants.
- Read-only client grants with RLS-filtered access; future mutations must use
  trusted server commands.
- Server-controlled feature flags shipped disabled.
- Manual-only fixture scheduling in the local competition prototype.
- Account ownership required for newly created competitions and matches.
- Table Tennis aligned to the approved best-of-three default.

Acceptance evidence:

- Remote migrations `20260816090000`, `20260817120000`, and `20260817124500`
  applied successfully.
- Remote schema lint passed with no errors.
- All 25 linked-database pgTAP/RLS assertions passed.
- Lint, strict TypeScript, environment and architecture checks passed.
- All 56 test files and 265 tests passed.
- Web export generated all 83 routes.
- Commit `294f376` (`Add non-cricket competition foundation`) pushed to
  `origin/master`.

## Phase 2 — Account-backed players, clubs, and reusable teams

Status: `COMPLETE`

Objective: replace free-text local entrants with real SportStage identities and
provide the reusable club/team roster model used by later competition phases.

Scope:

- Search and select SportStage accounts with an active profile for the chosen
  sport.
- Create and manage sport-specific clubs.
- Invite, accept, reject, leave, and remove club members.
- Create reusable teams within a club and maintain their rosters.
- Assign and revoke contextual club-manager and team-captain access.
- Require accepted membership in the same club before team membership.
- Record singles/doubles eligibility for every supported sport.
- Register individual account-backed players in leagues.
- Register account-backed club squads in tournaments.
- Snapshot tournament squads so later reusable-team changes do not rewrite
  competition history.
- Prevent duplicate membership and representation across squads in the same
  competition division.
- Add player, invitation, membership, club, team, and roster screens.
- Implement trusted server commands and audit events for every mutation.

Acceptance criteria:

- No Phase 2 workflow can persist a guest or free-text player identity.
- Cross-sport profiles cannot be added to a club, team, squad, or league.
- Invitation and membership state transitions are authorization checked and
  idempotent.
- Owners, managers, captains, members, and outsiders see only permitted data
  and actions.
- Unit, integration, migration, and RLS tests cover the complete workflow.

## Phase 3 — Cloud competitions, registration, and manual scheduling

Status: `COMPLETE`

Objective: replace the device-local competition prototype with server-backed
tournaments and leagues governed by an explicit lifecycle.

Scope:

- Owner creation and management of tournaments and individual-player leagues.
- Draft, registration, publication, live, completion, cancellation, archival,
  and ownership-transfer workflows.
- Registration windows, divisions, approvals, withdrawals, disqualifications,
  and roster locks.
- Owner-defined stages and labels without automatic draw generation.
- Manual creation, ordering, rescheduling, and cancellation of fixtures.
- Venue, court, timezone, start-time, check-in, and schedule-version handling.
- Optimistic concurrency and idempotency for schedule mutations.
- Owner/organizer permissions and complete audit history.
- Competition overview, entrants, fixtures, points, and officials interfaces.

Acceptance criteria:

- Tournament entries are squads and league entries are individual players.
- Only authorized owners/organizers can mutate competition configuration or
  schedule.
- Published schedules are stable, versioned, and safe under concurrent edits.
- No endpoint or interface offers automatic draw generation.
- Cloud and UI lifecycle tests pass across every supported sport.

## Phase 4 — Team ties, format templates, and lineup submission

Status: `COMPLETE`

Objective: model club-squad versus club-squad team matches as an ordered series
of individual rubbers.

Scope:

- Owner-drafted team ties containing any positive number of ordered matches.
- Singles, doubles, and mixed-doubles rubber types.
- Standard templates such as three singles plus two doubles and mixed-team
  combinations.
- Gender/category eligibility where required by competition rules.
- Per-tie lineup submission by captains from locked eligible squad rosters.
- Submission deadlines, revisions, reveal policy, approval, and immutable
  lineup snapshots once play begins.
- Rules limiting how many rubbers a player may contest and whether singles plus
  doubles participation is allowed.
- Duplicate-player, incomplete-pair, eligibility, and schedule-conflict
  validation.
- Predetermined order of play and controlled owner/official overrides with an
  audit reason.
- Majority threshold and early tie-clinch calculation while retaining all
  scheduled rubber records.

Acceptance criteria:

- Invalid or ineligible lineups cannot be submitted or started.
- Both squads are represented by account-backed players from their locked
  tournament snapshots.
- Rubber order and player restrictions are deterministic and server enforced.
- The overall tie winner is calculated correctly for every supported template.

## Phase 5 — Authorized scoring and resilient match synchronization

Status: `COMPLETE`

Objective: deliver production scoring for standalone matches, league fixtures,
and team-tie rubbers across all non-cricket sports.

Scope:

- Competition-owner and explicitly assigned match-official scoring access.
- Match-level official assignment without a global scorer account type.
- Server-authoritative immutable scoring events and derived score state.
- Sport-specific scoring, service, end changes, options, retirement,
  walkover, abandonment, correction, undo, and completion rules.
- Explicit doubles player order and server/receiver identity rather than only
  side-level service state.
- Offline event queue, retry, idempotency, conflict detection, reconciliation,
  and recovery from interrupted scoring sessions.
- Device handoff and protection against simultaneous unauthorized scorers.
- Read-only spectator mode for signed-in users who cannot score.
- Match linkage to fixtures, team ties, entrants, and lineup snapshots.

Acceptance criteria:

- Unauthorized users cannot write scoring events or alter match state.
- Replaying the immutable event log always produces the same result.
- Duplicate or reordered offline submissions cannot corrupt a match.
- Singles and doubles service rules pass sport-specific regression suites.
- Completed match results propagate exactly once to their fixture or rubber.

## Phase 6 — Results, standings, points, and player statistics

Status: `COMPLETE`

Objective: convert validated match results into competition outcomes and a
cross-sport player record.

Scope:

- Owner-configurable, versioned points systems and tie-break criteria.
- League standings from completed individual matches.
- Tournament squad standings and team-tie majority results.
- Rubber-level and overall tie result displays.
- Manual stage progression and owner scheduling of subsequent fixtures; no
  automatic draw generation.
- Corrections, reversals, abandoned results, and deterministic recomputation.
- Sport, format, opponent, competition, and date-based player statistics.
- Doubles partnership and team contribution statistics.
- Historical snapshots that remain stable after profile or roster changes.

Acceptance criteria:

- Recalculation from authoritative results is deterministic and idempotent.
- Points-rule changes are versioned and never silently rewrite published
  history.
- Corrections update all dependent tables without double counting.
- Users can view unified statistics across all their connected sports.

## Phase 7 — Public live discovery, following, and detailed viewing

Status: `COMPLETE`

Objective: provide a public SportStage front door while preserving the approved
boundary between guest snapshots and account-only detail.

Scope:

- Separate public landing page showing current live tournaments and matches
  across all sports.
- Guest-safe live snapshots with sport, competition, participants, status, and
  headline score only.
- Public competition discovery and shareable links.
- Account gate for detailed scorecards, timelines, insights, player statistics,
  and sport-app navigation.
- Signed-in following of matches, players, teams, clubs, and competitions.
- Personalized cross-sport following feed.
- Privacy-aware public player/profile cards.
- Cache, pagination, rate-limit, abuse-prevention, and stale-live-state handling.

Acceptance criteria:

- Guests can reach live snapshots without creating an account.
- Private, draft, unpublished, and account-only fields never enter guest
  responses.
- Detailed views consistently require authentication.
- Follow state and feeds work across every connected sport.

## Phase 8 — Notifications, operations, and production rollout

Status: `COMPLETE`

Objective: harden the completed platform for controlled production release.

Scope:

- Notifications for invitations, registration decisions, lineup deadlines,
  schedule changes, official assignments, match start, and final results.
- In-app notification center and deep links into the correct sport app.
- Observability for command failures, sync conflicts, scoring latency, public
  feed freshness, and authorization denials.
- Administrative support tooling based on audited, narrowly scoped operations;
  no global product power-user role.
- Data retention, account deletion, ownership transfer, archival, and recovery
  procedures for the new domain.
- Accessibility, responsive web/mobile behavior, performance, load, security,
  and disaster-recovery testing.
- Gradual per-sport rollout using the Phase 1 feature flags, with rollback and
  post-release monitoring.

Acceptance criteria:

- Security and RLS suites pass against the release database.
- Load and recovery targets are documented and met.
- Each feature flag has an owner, rollout sequence, monitoring signal, and
  rollback procedure.
- Release checklist passes on supported web and native targets.

## Phase 9 — Competitions that can be finished

Status: `IN PROGRESS`

Scope: every match can reach a result, and the table follows it. Winning point
and result saved together; recovery for matches already stuck; retirement,
walkover, abandonment, resume and reopen; organiser awards for matches never
played; automatic table and player statistics.

Acceptance:

- A lost connection on the winning point cannot leave a match without a result.
- Every ending updates the table and player statistics without a manual step.
- A mistaken result can be removed, and the table returns to what it was.
- A tie counts as soon as a side has won the majority of its matches.
- Walkovers earn the competition's walkover points.
- The migration is applied to production before a build that uses it is released.

## Phase 10 — Generated, editable draws

Status: `IN PROGRESS`

Scope: suggest round-robin, group and knockout draws from approved entrants and
seeds; organisers rearrange and confirm; winners progress to the next round.

Acceptance:

- No draw can be confirmed that leaves a match empty, repeats an entrant or
  includes someone who is not approved in that division.
- A confirmed draw creates its matches in one transaction, team-tie matches included.
- Winners advance after any kind of result. A corrected result corrects the next
  round until that round has been played, and is refused after that.
- A knockout cannot stall: ties have an odd number of matches and matches cannot
  be cancelled, only awarded.
- Groups have their own tables, and knockout matches earn no league points.
- The migration is applied to production before a build that uses it is released.

## Implementation log

### 2026-12-26: Phase 10, editable draws (code complete, not released)

- Commit: `Add editable draws for non-cricket competitions`.
- Migration: `20261226090000_editable_sport_draws.sql`, after `20261224090000`.
  Apply both **before** releasing the client. It adds `sport_draws` and
  `sport_draw_matches`, and re-ranks existing tables within each division.
- Validation: 12 PGlite tests run draws through the real commands; unit tests
  cover seeding, byes, groups, qualifiers and edits. The web build was driven in
  a browser against the migrated schema, from groups to a knockout champion.
- Review corrections: the chosen format survives a save; new fixtures no longer
  collide with an existing position after others are removed; the team-tie match
  editor fits a phone screen.
- Not verified: the production database, and native iOS and Android builds.
- Deferred: scheduling many matches at once, third-place matches, replacing an
  entrant after play starts, head-to-head tie-breaks, doubles pairs in leagues.

### 2026-12-24: Phase 9, competitions that can be finished (code complete, not released)

- Commit: `Make non-cricket competitions finishable`.
- Migration: `20261224090000_finishable_sport_competitions.sql`. It backfills
  winners and refreshes tables for existing results. Apply it **before** releasing
  a client that contains this phase: the new screens read its columns.
- Validation: 17 PGlite tests run the real migrations; unit tests cover results,
  timeline and analytics; lint passes. The web build was driven in a browser
  against the migrated schema: winning point, reopen, undo, saving a stuck match,
  retirement, table, walkover, tie award, completion warning.
- Known failures, both also on the previous commit: type errors in
  `RootAccessGate.tsx` when Expo's generated route types are missing, and a
  timeout in the 200-run spoiler-guard test under full-suite load (passes alone).
- Review corrections: ended matches no longer show `LIVE` or `SERVING`; dialogs
  keep their content while closing; decided fixtures no longer offer check-in;
  doubles head-to-head points are no longer counted twice.
- Not verified: the production database, and native iOS and Android builds.
- Deferred: draws (Phase 10); head-to-head tie-breaks; result notifications.

### 2026-08-17 — Phase 1 completed

- Status changed from `IN PROGRESS` to `COMPLETE`.
- Commit: `294f376` (`Add non-cricket competition foundation`).
- Migrations: `20260816090000`, `20260817120000`, `20260817124500`.
- Validation: remote schema lint, 25 linked pgTAP/RLS assertions, 56 test files,
  265 tests, strict TypeScript, lint, architecture checks, and 83-route web
  export passed.
- Review corrections: removed automatic draws, required account ownership for
  new competitions and matches, tightened owner/official authorization,
  searched ordinary accounts for official assignment, and changed Table Tennis
  to best of three.
- Deferred to Phase 2: replacing the current free-text local entrant prototype
  with account-backed invitations and reusable rosters.

### 2026-08-17 — Phase 2 completed

- Status changed from `IN PROGRESS` to `COMPLETE`.
- Commit: `e4007e3` (`Add account-backed sport rosters`).
- Migrations: `20260817140000`, `20260817143000`, `20260817150000`,
  `20260817151500`.
- Validation: remote schema lint, 29 linked pgTAP/RLS assertions, 57 test
  files, 275 tests, strict TypeScript, lint, environment and architecture
  checks, and a 98-route web export passed.
- Delivered: same-sport player search; trusted, audited club/team/access
  commands; private invitation previews; reusable rosters; manager and captain
  assignments; membership leave/remove actions; singles/doubles eligibility;
  and account-backed league and tournament registration across all five sport
  apps.
- Review corrections: blocked direct sport-profile self-provisioning, hid
  account identifiers outside contextual roster access, made invitation retries
  idempotent, fixed typed leave/remove transitions found by remote schema lint,
  rejected guest identities at the local persistence boundary, and blocked a
  reusable tournament squad from entering scoring before a lineup exists.
- Deferred work: server-backed competition registration and roster locking are
  Phase 3; team-tie templates and lineup submission are Phase 4; cloud player
  statistics and public player cards are Phases 6 and 7.

### 2026-08-20 — Phase 3 completed

- Status changed from `IN PROGRESS` to `COMPLETE`.
- Commit: `7074232` (`Complete non-cricket competition validation`).
- Deployed migrations: `20260818100000`, `20260818120000`, `20260818121000`,
  `20260818122000`, `20260818123000`, `20260818124000`, `20260818130000`,
  `20260818131000`, `20260818132000`, and `20260818133000`.
- Linked database validation: all seven Phase 3 pgTAP files passed, covering
  141 assertions for lifecycle authorization, registration privacy and
  re-registration, squad control, timezone validation, capacity, check-in,
  points rules, officials, manual ordering, RLS visibility, optimistic
  concurrency, and idempotency.
- Application validation: 73 test files and 338 tests passed together with
  strict TypeScript, lint, environment, architecture, and a 108-route web
  export. Exact cloud competition route wiring is checked for all five sports.
- Supabase advisors reported no error-level findings. Authenticated RPC wrapper
  and existing multiple-policy performance warnings remain documented for
  later platform hardening.
- Review corrections: centralized lifecycle actions shared by the API and UI;
  added same-request replay and conflicting-request idempotency assertions; and
  made Phase 3 database fixtures compatible with hardened sport-profile RLS and
  reliable against a populated linked project.
- Deferred work: ordered team-tie match drafts belong to Phase 4; lineup
  submission, scoring synchronization, results, public live discovery, and
  notifications remain in Phases 4 through 8.

### 2026-08-20 - Phases 4 and 5 completed

- Status changed from `IN PROGRESS` to `COMPLETE`.
- Commit: `481a204` (`Complete non-cricket team ties and scoring`).
- Migrations: `20260820140721`, `20260820143930`, and `20260820150350`.
- Delivered: team-tie templates and lineups, audited tie operations, authorized
  event-sourced scoring, leases, conflict handling, and offline replay support.
- Release validation: included in the 367-test full suite and linked RLS review.
- Deferred work: result projections, public discovery, and production operations
  were completed in Phases 6 through 8.

### 2026-08-21 - Phases 6, 7, and 8 completed

- Status changed from `PENDING` to `COMPLETE`.
- Migrations: `20260821060858`, `20260821060902`, `20260821060906`,
  `20260821062745`, and `20260821064105`; all are applied to the linked
  Supabase project.
- Delivered: versioned points and deterministic standings/statistics; audited
  corrections and manual progression; guest-safe discovery, follows, feeds,
  and opt-in public cards; notifications, scoped support, retention, recovery,
  observability, and per-sport rollout plans.
- Product surfaces: public live discovery and shareable player cards, the
  authenticated following feed and notification center, cloud standings,
  unified profile statistics, and manager-scoped recovery tools are wired into
  Expo Router and the established sport competition screens.
- Database validation: 36 linked pgTAP authorization/schema assertions, 8
  linked load/recovery assertions, and 10 linked surface/privacy assertions
  passed. The load exercise covered 200 public discovery calls and two
  checksum-equivalent projection rebuilds.
- Application validation: 80 test files and 376 tests, strict TypeScript, lint,
  environment, and architecture checks passed. The 112-route web export plus
  Android and iOS production exports passed; iOS uses Google's sample AdMob app
  ID until production setup.
- Advisor review: no error-level findings. Intentional authorized RPC-wrapper,
  dashboard leaked-password-protection, and legacy policy-performance warnings
  are recorded in the production runbook.
- Review corrections: rubber-result revisions now recalculate the team-tie
  winner, standings, and player statistics in one transaction; rollout
  validation preserves current feature percentages and does not widen release.
- Deferred work: replace the sample iOS AdMob ID and enable leaked-password
  protection before broad production rollout; no roadmap implementation phase
  remains.

### 2026-08-24 - Account-backed cloud scoring integration completed

- Status remains `COMPLETE`; this correction closes the gap between the Phase 2
  identity rule and the Phase 5 standalone scoring surface.
- Migration: `20260824063335_require_account_backed_sport_match_players.sql`
  deployed to the linked Supabase project on 2026-08-24.
- Delivered: account-only standalone player selection, immutable match-player
  snapshots linked to sport profiles, participant-aware cloud history and stats,
  tournament/league fixture scoring preparation, team-tie lineup management,
  realtime feed navigation, and validated fixture-winner completion events for
  Badminton, Tennis, Padel, Table Tennis, and Pickleball.
- Application validation: 99 test files and 442 tests, strict TypeScript, lint,
  architecture checks, and migration source checks passed.
- Activation validation: Badminton, Tennis, Padel, Table Tennis, and Pickleball
  are `AVAILABLE` with app routes; cloud competitions and the shared offline
  scoring, public live, and follows/insights flags are enabled at 100%. All four
  rollout plans report five sports at stage 100, and no reserved sport link
  remains `COMING_SOON`.
- Database validation: the migration's transactional assertions passed on the
  linked project and a 12-assertion pgTAP test was added. The CLI pgTAP helper
  still requires the unavailable local Docker engine, even with `--linked`.
- Review corrections: standalone feeds are no longer readable by every signed-in
  account; creators and participating player accounts retain detailed access,
  while guest discovery continues to use the safe public snapshot surface.

### 2026-09-22 — Shared tournament sponsorship extension

- Added the shared sponsor editor and displays to badminton, tennis, padel,
  pickleball and table-tennis cloud competitions and match feeds, alongside cricket.
- Commit: uncommitted workspace changes; existing phase statuses are unchanged.
- Migration: `20260922142523_add_tournament_sponsors.sql` (prepared, not deployed).
- Validation: 37 new domain/API/PostgreSQL policy tests; complete suite 522 tests.
  Mobile/desktop browser checks cover CRUD, logo upload, failed-save recovery,
  hidden sponsors, spectator permissions and placement filtering.
- Review correction: qualified the Storage object name in logo-reference policies;
  executable SQL tests verify readable logos and protection of referenced objects.
- Release work: apply migration in the intended environment, run Supabase advisors,
  verify native image picking/sharing. Racquet image exports and sponsor billing
  are outside this extension. See `TOURNAMENT_SPONSORS.md` for operations details.

## Player analytics extension

Status: `COMPLETE`

Scope: extend Phase 6 with independent Tennis, Badminton, Padel, Table Tennis,
and Pickleball analysis modules; optional versioned rally observations; animated
player diagrams; match replay; competition, opponent, format and period filters.

Acceptance: domain regressions cover undo, attribution, pressure, missing data,
and incomplete results; API checks cover payload preservation and pagination;
lint, strict types, the full test suite and web export pass. Native interaction
and motion checks are tracked separately in `racquet-player-analytics.md`.

### 2026-10-13 — Player analytics extension completed

- Status changed from `IN PROGRESS` to `COMPLETE` after automated acceptance passed.
- Commit: uncommitted workspace changes.
- Migrations: none; observations use the existing authorized POINT JSON payload.
- Delivered: animated rate comparisons, court zones, trend bars, serve/return
  flow, controlled rally playback, sport signatures, and data coverage.
- Review corrections: missing data remains unknown; doubles pair outcomes and
  individual finishes are distinct; pressure uses the actual scoring rules;
  undone and invalid logs cannot inflate metrics; long event logs are paged.
- Validation: 76 focused analytics, scoring and API tests passed; full
  `npm run build:check` passed with lint, strict types, 159 test files / 916 tests,
  environment and architecture checks, and web export of all 119 routes.
  Final playback lifecycle/filter changes also passed focused lint and types.
- Deferred: device interaction verification, all-time history beyond the latest
  100 accessible matches, sensor/video shot tracking and shot-attempt conversion.

### 2026-12-23 — Non-cricket sports hidden behind the release toggle

- Commit: `Hide non-cricket sports behind the release toggle`.
- Migrations: none.
- Outcome: the existing flag now fails closed, and covers sport routes, direct
  and return links, watch pages, notifications, live and upcoming feeds, sport
  pickers, help guides and multi-sport wording.
- Review corrections: saving a profile while sports are hidden would have
  removed the member's hidden sports and archived those player profiles, so
  they are now sent back unchanged. A hidden primary sport no longer sends a
  member who also has cricket back through setup.
- Validation: lint, 212 test files / 1578 tests, environment and architecture
  checks, and web exports with the flag off and on. Browser checks of both
  exports used mocked server responses. `npm run typecheck` reports only the
  `RootAccessGate.tsx` route-segment errors that a fresh checkout already had.
- Deferred: making the non-cricket product release-ready; marketing pages under
  `website/` still describe all sports.

## Phase completion update template

Copy this section into the implementation log when a phase is completed:

```text
### YYYY-MM-DD — Phase N completed

- Status changed from `IN PROGRESS` to `COMPLETE`.
- Commit: <hash> (<summary>).
- Migrations: <identifiers or none>.
- Validation: <tests, database checks, builds, and manual checks>.
- Review corrections: <issues found and resolved>.
- Deferred work: <explicitly assigned future phase or none>.
```
