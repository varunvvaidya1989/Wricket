# Live video agent team

How SportStage's lightweight live streaming ([plan](../lightweight-live-streaming-plan.md)) is built by a team of agents. The agent definitions live in `.claude/agents/streaming-*.md` and can be reused for later phases.

## Team

| Agent | Delivers |
|---|---|
| **Lead** (main Claude session) | Shared contract, dependencies, task briefs, integration, final gate, commit. Only the lead changes `lib/streaming/contract.ts` and `lib/streaming/streamApi.ts`. |
| **streaming-backend** | `match_streams` migration, `stream-*` Edge Functions, Cloudflare Stream adapter, webhook, setup doc. |
| **streaming-viewer** | Player, score overlay, spoiler guard, live-video badge, replay. |
| **streaming-publisher** | Publisher library choice, native config and permissions, "Go live" screen, state machine, quality profiles. |
| **streaming-reviewer** | Independent security/correctness review of the combined change and the full build gate. Read-only. |

## Flow

1. Lead writes the contract (`lib/streaming/contract.ts`), the client API (`lib/streaming/streamApi.ts`) and installs shared dependencies.
2. Backend, viewer and publisher work **in parallel in the same working tree**, each only inside the files they own (see each agent definition). Anything outside their area goes back to the lead as a request in their final report.
3. Lead integrates, fixes conflicts and runs `npm run build:check`.
4. Reviewer reviews the combined change. Lead fixes confirmed findings and re-runs the gate.
5. Lead commits. Release steps (applying the migration, setting secrets, enabling the flag, store builds) need the product owner's go-ahead.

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
