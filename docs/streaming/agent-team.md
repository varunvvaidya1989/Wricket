# Live video agent team

How SportStage's lightweight live streaming ([plan](../lightweight-live-streaming-plan.md)) is built by a team of agents. The agent definitions live in `.claude/agents/streaming-*.md` and can be reused for later phases.

## Team

| Agent | Delivers |
|---|---|
| **Lead** (main Claude session) | Shared contract, dependencies, task briefs, integration, final gate, commit. Only the lead changes `lib/streaming/contract.ts` and `lib/streaming/streamApi.ts`. |
| **streaming-backend** | `match_streams` migration, `stream-*` Edge Functions, Cloudflare Stream adapter, webhook, setup doc. |
| **streaming-viewer** | Player, score overlay, spoiler guard, live-video badge, replay. |
| **streaming-publisher** | Publisher library choice, native config and permissions, "Go live" screen, state machine, quality profiles. |
| **streaming-tester** | Cross-cutting tests (contract, RLS, realtime fan-out, signing, allowance), load simulation, device test plan, full suite. Never edits product code. |
| **streaming-reviewer** | Independent security/correctness review of the combined change and the full build gate. Read-only. |

## Flow

1. Lead writes the contract (`lib/streaming/contract.ts`), the client API (`lib/streaming/streamApi.ts`) and installs shared dependencies.
2. Backend, viewer and publisher work **in parallel in the same working tree**, each only inside the files they own (see each agent definition). Anything outside their area goes back to the lead as a request in their final report.
3. Lead integrates, fixes conflicts and runs `npm run build:check`.
4. Tester tests the combined change and reports defects; builders or the lead fix them.
5. Reviewer reviews the combined change. Lead fixes confirmed findings and re-runs the gate.
6. Lead commits. Release steps (applying the migration, setting secrets, enabling the flag, store builds) need the product owner's go-ahead.

## Rules for every agent

- Work from `mobile/`. Strict TypeScript, Expo lint clean, tests beside the code (`*.test.ts`, Vitest).
- Everything is off unless `isLiveVideoEnabled()` is true (`EXPO_PUBLIC_ENABLE_LIVE_VIDEO=true`). With the flag off the app must behave exactly as before.
- Do **not**: commit, push, deploy, run `eas`, apply migrations to hosted Supabase, set real secrets, or edit applied migrations.
- Never log, store or expose ingest keys or provider secrets.
- Another agent may be editing other files at the same time: do not reformat, rename or "tidy" files you do not own, and do not run `git checkout`/`git stash`/`git reset`.
- Running `npx vitest run <your tests>`, `npx tsc --noEmit` and `npm run lint` is fine. If `tsc` or lint fails only in another agent's files, mention it and move on.

## Definition of done (per agent)

- Deliverables in the agent definition exist and work.
- Own tests pass; `npx tsc --noEmit` and `npm run lint` show no errors in owned files.
- Final report: files changed, decisions taken, what was verified and how, what could not be verified (for example on a real device), and any requests for the lead.

## Scaling stage 1 ownership ([plan](scaling-plan.md))

The first migration (`20261214100000_match_streams.sql`) is **applied to production**: never edit it. Stage 1 database work goes in a new migration.

| Owner | Files |
|---|---|
| Lead | `lib/streaming/contract.ts`, `lib/streaming/streamApi.ts`, `lib/live/matchFeedContract.ts`, `.env.example`, `docs/streaming/scaling-plan.md`, `docs/streaming/release-checklist.md`, this file |
| streaming-backend | `supabase/migrations/20261215090000_streaming_scale_stage1.sql` and its PGlite test `lib/streaming/streaming-scale-migration.test.ts`; `supabase/functions/stream-*` (including new `stream-playback`, `stream-admin-end`); `supabase/functions/_shared/streaming/**`; `[functions.stream-*]` in `supabase/config.toml`; `docs/streaming/backend-setup.md` |
| streaming-viewer | `lib/live/matchFeed.ts` (+ tests), the subscription functions in `lib/supabase/liveMatchApi.ts` (add flag-gated paths, do not change the flag-off behaviour), `app/wricket/match/[id]/live.tsx`, `app/wricket/(tabs)/live.tsx`, `app/wricket/tournament/[id]/live.tsx`, `app/wricket/team/[id].tsx` (subscription calls only), `components/streaming/StreamPlayer.tsx`, `components/streaming/useLiveScoreSnapshot.ts`, `lib/streaming/useMatchStream.ts`, new viewer components under `components/streaming/` |
| streaming-publisher | `components/streaming/publisher/**`, `lib/streaming/publisherState.ts`, `lib/streaming/qualitySelection.ts` (+ tests) |
| streaming-tester | `lib/streaming/scale/**`, `scripts/streaming/**`, `docs/streaming/device-test-plan.md`, `docs/streaming/test-report.md` |
| streaming-reviewer | `docs/streaming/review.md` |

## YouTube streaming ownership ([requirements](youtube-streaming-requirements.md))

| Owner | Files |
|---|---|
| Lead | `lib/streaming/contract.ts`, `lib/streaming/streamApi.ts`, `docs/streaming/youtube-streaming-requirements.md`, `package.json` dependencies |
| streaming-backend | `supabase/migrations/20261217090000_youtube_streaming.sql` + `lib/streaming/youtube-migration.test.ts`; `supabase/functions/stream-*`, `_shared/streaming`, `_shared/youtube`, `youtube-connect`, `youtube-oauth-callback`; `docs/streaming/backend-setup.md` |
| streaming-viewer | `components/streaming/YouTubePlayer.tsx` / `.web.tsx`, `components/streaming/youtubeEmbed.ts` (+ tests; not `youtubePlayer.ts`, which clashes with `YouTubePlayer.tsx` on case-insensitive file systems), `StreamPlayer.tsx`, `StreamScoreBug.tsx`, `app/badminton/match/[id]/watch.tsx` |
| streaming-publisher | `components/streaming/publisher/**`, `components/streaming/youtube/**`, `lib/streaming/youtubeConnectionApi.ts`, `app/youtube-connected.tsx`, the card insertion in `app/account.tsx`; phase 2: the forked publisher package |
