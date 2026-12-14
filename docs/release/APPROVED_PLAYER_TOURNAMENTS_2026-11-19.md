# Approved players in My tournaments

The tournament list previously recognised owners, active team account members,
active tournament members and followers. Approving a player application did not
establish any of those relationships until a later team allocation, so approved
players could miss their tournament in My tournaments.

Migration `20261119091937_include_approved_players_in_my_tournaments.sql` updates
the existing private `list_relevant_tournament_ids()` implementation. Approved
applications now qualify immediately, including applications approved before the
update and players waiting for team allocation. Account-linked players on a
tournament team roster also qualify without a separate team account membership.
Identity comes from the registration account ID or `players.profile_id`, never
names, contact details or the account that created the player record.

Existing owner, team, tournament-member and follower eligibility is retained.
Overlapping relationships produce one tournament, with owner/team precedence.
Pending, rejected and withdrawn applications do not independently qualify.
Removing a roster player or revoking approval removes that eligibility; another
valid relationship, including a manual follow, can still retain the tournament.
No staff memberships, write permissions, application statuses or payment flags
are changed.

The existing public RPC and response shape are retained, so deployed web and
Android clients receive the correction through their normal focus/refresh sync.
No frontend release is needed. The function remains private, uses an empty
search path and permits execution only by authenticated clients through the
existing invoker wrapper. Signed-out calls return no tournaments.

**Deployed to SportStage production Supabase on 19 November 2026.** Migration
history and a separate post-commit check confirmed the update. Both existing
approved players' tournament relationships passed verification. Counts stayed
at 21 Auth accounts, two tournaments, 22 roster entries and two applications;
application records were not modified. Security advisors reported the same 82
existing warnings with no added findings.

Verification: ten PostgreSQL regression cases cover historical approvals,
approval transitions, roster identity, removal, overlap, existing relationships
and anonymous access. A production rollback-only trial verified both existing
approved applications without modifying application data. `npm run build:check`
passed lint, strict TypeScript, 1,007 tests across 173 files, environment and
architecture checks, and the web export of 122 routes. Private evidence and
the previous function definition are retained under
`.e2e/approved-player-tournaments-2026-11-19/`.
