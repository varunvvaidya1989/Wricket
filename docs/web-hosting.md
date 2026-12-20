# Expo web hosting

SportStage uses EAS Hosting at **https://sportstageapp.expo.app**. A custom
domain is optional. The project is `@vcreativestudio/sportstage` and its existing
Hosting subdomain is `sportstageapp`; omit `--dev-domain` when deploying.

## Latest verified deployment

20 December 2026 (later). Production deployment **asmwwnype9** from `bb62ec6` fixes touch scrolling over fixture cards on the tournament Matches tab (a `FlatList` with `scrollEnabled={false}` set `touch-action: none` on web). Same toggles as below: live video and AuctionYodha import off. Entry bundle SHA-256 `ea79bc6bd75d60785fcbebc49bab860bafbfc1b1c85cae531381893e4dbec74f` matches the export; guest pages loaded with zero browser errors. A local touch-swipe test on a seeded tournament with six fixtures scrolled after the fix and did not before. Test link **https://sportstageapp--tournament-import-test.expo.app** is the same commit with both toggles on (deployment **ykpx8pre1d**, SHA-256 `e86ca1a5641317a1b86d1910882d5b9de80b39447caf694f1ea4c8a9f96a3f69`). Rollback: **0n38nbl711**, then **zb50qjxuwj**.

20 December 2026. Production deployment **0n38nbl711** at **https://sportstageapp.expo.app** from `a9749d1` (branch `feature/auction-yodha-import`): Quick Match, every squad match in My matches, Excel player import (server flag `tournament_excel_import`), the tournament screens redesign and the phone-only AuctionYodha change. **Live video off** (`EXPO_PUBLIC_ENABLE_LIVE_VIDEO=false`, which also hides YouTube) and **AuctionYodha import off** (`EXPO_PUBLIC_ENABLE_AUCTION_YODHA_IMPORT=false`); broadcast scores on. Entry bundle SHA-256 `4cb1e754514a716e77138ed5e1ea862e63d36faf245f2f43df69971abf2ae6a0` matches the export. Gate: lint, types, env and architecture checks, web export and **1,904 of 1,905 tests** (the YouTube end-to-end test fails because it fixes a 16 December go-live time; it fails the same without these changes). AuctionYodha web spec 4/4 with the build switch on. Preview and production guest pages loaded with zero browser errors; signed-in screens were not checked in a browser. Rollback: **zb50qjxuwj**.

The same commit with **live video and AuctionYodha import on** is at **https://sportstageapp--tournament-import-test.expo.app** (deployment **y8y7ydvbci**, entry bundle SHA-256 `6f1ba927edba65c113ca1b9169f3a850848f33d9be138934287ec2c0ae53b362`, matches the export). Never deploy that export with `--prod`. Export each build with `--clear`: Metro's cache does not key on `EXPO_PUBLIC_` values.

## Previous deployment (17 December 2026)

17 December 2026. Production deployment **zb50qjxuwj** at **https://sportstageapp.expo.app** shows every squad match in My matches (cricket and other sports). Built from `13434bc` (branch `build/android-quick-match-20261216`) plus the uncommitted My matches change, without the YouTube work; live video off, broadcast scores on. Full gate: **1,591 tests / 214 files**. Preview and production passed guest page checks with zero browser errors, and the hosted entry bundle matches the export, SHA-256 `5d6cabdfcc192ecae631139e689454108c9fb7d247f6d94c3bf7adc6fbedd49a`. The signed-in My matches screen was not checked in a browser. Rollback: **p03w0a6a0h** (Quick Match, 16 December 2026).

## Previous live video deployments

15 December 2026. Production deployment **enzv14ojeh** at **https://sportstageapp.expo.app** turns **live video off** and keeps broadcast scores on (`EXPO_PUBLIC_LIVE_BROADCAST=true`, `EXPO_PUBLIC_ENABLE_LIVE_VIDEO` unset), from source `0f743e7`. Hosted entry bundle matches the export, SHA-256 `04847ca8b98f96e647c238ee54fcba36b4b2296dada76182d8e5adae5f8723b0`. Full gate: **1,376 tests / 200 files**. Rollback: **wf9ig05txb**.

Live video is tested separately at **https://sportstageapp--live-video-test.expo.app** (deployment **4w8ntmjw9o**, 15 December 2026, source `40796bb`, adds badminton live video; live video and broadcast scores on; entry bundle SHA-256 `03a56ecbba936009dd1c771fda9d5f8f12acd2f2f85c6fbab27fa1f499003e33` matches the hosted file; previous preview **fih8d0c2wm**). Never deploy that export with `--prod`.

## Previous streaming stage 1 deployment

14 December 2026. Streaming stage 1 is live in web deployment **wf9ig05txb** at **https://sportstageapp.expo.app**, with live video and broadcast scores enabled. The production entry bundle matches the preview export. Supabase migration **20261215090000** and all seven streaming Edge Functions are active. Cloudflare signing secrets are installed, the recording webhook points to this project, and the stream sweep is scheduled. Hosted checks confirmed the guest score topics and rejection of unauthenticated streaming requests.

The Android internal build was started with the `streaming` profile as [build 7a6a154f](https://expo.dev/accounts/vcreativestudio/projects/sportstage/builds/7a6a154f-b85b-491f-a350-11ff218497b5). The platform moderator assignment and physical device pilot are tracked in the [streaming release checklist](streaming/release-checklist.md).

## Previous shared organiser deployment

12 December 2026. Shared cricket organiser access is live in deployment **ugy1irgwf6** at **https://sportstageapp.expo.app**. Owners grant and remove co-organisers through **Manage tournament → Organiser access**. Co-organisers manage registrations, payment status, teams, fixtures, scorers and settings. The owner controls organiser access and tournament deletion.

Supabase migration **20261212133954_shared_cricket_organisers** is applied and recorded. Production schema rehearsal and live owner/co-organiser permission checks passed. Preview and production each passed actual sign-in, grants, private tournament access, team creation, revocation and management denial after revocation, with responsive checks at 320/390/1280 widths and zero browser errors. Hosted JavaScript matches the tested export with SHA-256 **8316f94c0a6a853e1d60e60b9f1403863112d03f4f4446aba0a2a2d9f7034f0e**. Validation includes **1,024 tests / 174 files**, lint, strict types, project checks and web export. Security advisor comparison found zero added findings. Temporary accounts and the verification tournament were removed, and checksums across ten production business tables matched the pre-release snapshot. Web rollback is **mt5hs2tjh9**. Private deployment evidence is under `.e2e/shared-organisers-release/`.

## Previous banner link deployment

19 November 2026, tournament banner link: **23m7f368yy** is live. The complete tournament card, exported image footer and shared link now use `https://sportstageapp.expo.app/tournament?id=…`, preserving the tournament ID. Full gate passed **1,007 tests / 173 files**, lint, strict types, project checks and **122 routes**. Preview and production checks confirmed the new domain, matching exported/hosted bundles, HTTP 200 on the tournament route and retained isolation headers. Live bundle SHA-256: `73c2dd66c0b03f1d598a767d57b452d4d8ba9c6ddff1e5d5cee8c55cf766a8fe`. Rollback: **8t4tu4dhkp**. This release changes web hosting only; Android builds and Supabase were not changed. Private evidence: `.e2e/banner-link-release-2026-11-19/`.

## Previous linked-login deployment

19 November 2026, linked login methods: **8t4tu4dhkp** is live. Email-first signup verifies a phone by voice call on the same Auth account; existing phone-only users can verify an email through Account & privacy. The Supabase migration and signup hook are enabled. Full gate passed **997 tests / 172 files**, lint, strict types, project checks and **122 routes**. Preview and production passed six mocked linking/onboarding browser cases each at 320/390/1280 widths with zero browser errors/accessibility violations. Actual backend verification confirmed signup rejection and identity requirements, without sending verification messages. Live bundle SHA-256: `a94d6d198e010db771c729931c57aef30be74ef26acfecfdaa85d9c90f8969b2`. Web rollback: **vey2thn1np**; restore prior backend policy together if reverting new-account onboarding. Android 2.0.1 (15) is building separately. [Release record](release/LINKED_LOGIN_METHODS_2026-11-19.md).

## Previous profile sign-out deployment

18 November 2026, profile sign-out follow-up: **vey2thn1np** is live. **Sign out** is available directly below the profile account options, with busy/error handling and return to live scores. Full gate passed **976 tests / 170 files**, lint, strict types, project checks and **121 routes**. Preview and production passed actual sign-in/sign-out checks at 320/390/1280 widths, failed-sign-out retry and private-profile denial after logout, with zero browser errors/accessibility violations. Disposable accounts were removed. Live bundle SHA-256: `04f70bed65868cfba1ba9c9351a03fd70a65b5a2275c3546df2ac0e36d5cd29a`. Rollback: **vyfuuejdvi**. Android remains cancelled. [Release record](release/RELEASE_2026-11-18.md).

## Previous voice-call OTP deployment

18 November 2026, voice-call OTP follow-up: **vyfuuejdvi** is live. Login now explicitly offers **Voice call**, **Call me with an OTP**, instructions to answer the automated call and enter the six-digit code, and matching resend/error guidance. The production gate passed lint, strict types, **976 tests / 170 files**, project checks and **121 routes**. Preview and production voice-call flow checks passed at 320/390/1280 widths with zero browser errors/accessibility violations. Live bundle matches the export, SHA-256 `1925ced3f66d8f12307ac0a386b10dd7e5470362b12dd2cb1353abe0ae2f556d`. Rollback: **kr8x4nx5rx**. Android remains cancelled. [Release record](release/RELEASE_2026-11-18.md).

## Previous sign-in design deployment

18 November 2026, sign-in design follow-up: **kr8x4nx5rx** is live from source `410ebc8`. Compact Email/Phone selection, one primary action, larger fields, password visibility and dark autofill replace the former button stack. Full gate: 976 tests / 170 files, 121 routes. Local, preview and production auth checks passed at 320/390/1280 widths with the primary action above the fold and zero browser errors/accessibility violations. Preview also passed actual hosted sign-in/profile completion and fixture cleanup. Live bundle matches the export: SHA-256 `eb0a35e12dfc4e652e9693561e45bc6a33a048496c7332742348a8dcc3e3d9c5`. Rollback: **flc783c3w7**. [Release record](release/RELEASE_2026-11-18.md). Android was cancelled at the user's request and has not been submitted.

## Earlier November deployment

18 November 2026: **flc783c3w7** is live. Source `bc13c33`; full gate passed 976 tests / 170 files and 121 routes. Preview and production passed phone/desktop first-time profile completion, selected-sport routing, private-data isolation, upload/retry and home/auth/support accessibility checks with zero browser errors/violations and fixture cleanup. Live bundle SHA-256: `e8138447a7b446427ef2f85718e4c654651c12876f0c498f7656682dddb8902d`. Rollback: **b3r7em2cob**. [Release record](release/RELEASE_2026-11-18.md). SMS carrier delivery remains unresolved.

## Previous verified deployment

Coverage 4 production: **b3r7em2cob** (deployed 2026-10-13; final acceptance 2026-10-14). Preview and production each passed 39 account/recovery and root/scoring accessibility states with zero page errors/violations and fixture cleanup. Actual password recovery returns to setup; avatar/account deletion retries safely. Hosted migration 20261013142242 is applied. Build gate: 939 tests / 163 files, 119 routes. Live bundle SHA-256: `e92779e3d3e899af6d58aa78c2622ba4b6e7d61631fc973e1dee5d2d0f1de65c`. Rollback: **cmby29do6t**. Email delivery and native release gates remain deferred. [Review](verification/REST-OF-APP-COVERAGE4.md).

## Previous accessibility deployment

Coverage 3 production: **cmby29do6t** (2026-10-13). Preview and production each passed 57 accessibility states, keyboard scoring, responsive forms and organiser offline/retry with zero page errors and fixture cleanup. Live bundle SHA-256: `f568ffc1f1323bc97ae70f2f69bded14fab53d704788d78b8613cd00beb77c73`. Build gate: 916 tests / 159 files, 119 routes. Rollback: **hky6k7mpox**. [Review](verification/REST-OF-APP-COVERAGE3.md).

## Previous forms deployment

Coverage 2 production: **hky6k7mpox** (2026-10-13). Forms/help/identity and destructive-data review acceptance passed on preview and production at 320, 390 and 1280 widths with zero browser errors and fixture cleanup. Final hosted bundle matches the export byte for byte: `a4bb30024966418a32f13bb285207b40d4cb27d9a6429e527446651fd3113175`. Full gate: 906 tests / 157 files, 119 routes. Rollback: **pdb79xgsdb**. [Review](verification/REST-OF-APP-COVERAGE2.md).

## Previous archive deployment

Coverage 1 production: **pdb79xgsdb** (2026-10-12). Archive/fallback responsive,
empty, missing, failure/retry and guest checks passed on export, preview and
production with zero browser errors. Live bundle matches the reviewed export:
`88627feed00270fe226bcdf768493ba3d16a8447e16b7e2d22e5c60e072891a1`.
Build gate: 906 tests, 157 files, 119 routes. Rollback: **oamho42ghy**.
[Review](verification/REST-OF-APP-COVERAGE1.md).

## Previous organiser deployment

Published on 2026-10-12: **`oamho42ghy`**. Production is
[sportstageapp.expo.app](https://sportstageapp.expo.app/); the tested preview is
[sportstageapp--oamho42ghy.expo.app](https://sportstageapp--oamho42ghy.expo.app/).
The production alias was promoted after preview acceptance. The live JavaScript
bundle matches the local export byte for byte (SHA-256
`8aafa843bb48097eb2b78ae7d0f3461d9807ff897c6a653ef868b91e69d657ab`).

Validation: 906 tests in 157 files, lint, TypeScript, project checks and production
export of 119 routes passed. Preview and production browser checks passed for
actual password sign-in return, the organiser workspace, six task destinations,
guest sign-in boundaries, direct refresh and offline lifecycle submission with
reconnect/retry. Checked widths 320, 390 and 1280 with zero page errors. Both
isolation headers are present and hosted JavaScript matches the export. Scoped
hosted test accounts and competitions were removed. Local acceptance additionally
covered real entry approval, scheduling, failed-save retry and club/team roles.
[Design review and screenshots](verification/REST-OF-APP-UX4.md).

Evidence is in ignored `.e2e/web-release/ux4-preview/` and `ux4-production/`,
with sanitized reports/screenshots under `docs/verification/rest-of-app-ux4/`.
Expo's free tier throttled an earlier rapid check; accepted checks pace requests.
No hosting-plan change was made. Native validation remains a separate release
gate. Re-run using locally configured, authorised hosted acceptance credentials:

```powershell
node scripts/e2e/verify-hosted-stage-release.mjs https://sportstageapp.expo.app
```

Previous production deployment: **`nw7ip46h5y`**. If rollback is required, promote
that existing deployment without rebuilding:

```powershell
eas deploy:alias --prod --id=nw7ip46h5y --non-interactive
```

## Build and deploy

Run from `mobile/`. Sign in with `eas login` if needed. The signed-in account must
have access to the `vcreativestudio` Expo organization.

Ensure `.env.local` contains the production client configuration before exporting:

- `EXPO_PUBLIC_SUPABASE_URL`
- `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
- `EXPO_PUBLIC_GOOGLE_MAPS_API_KEY`

Only client-safe values belong in these variables. Expo embeds them in the web
bundle at export time. Native build profile variables in `eas.json` do not
automatically configure a local web export.

PowerShell:

```powershell
$env:APP_ENV = 'production'
$env:EXPO_PUBLIC_ENABLE_NON_CRICKET_SPORTS = 'true'
npm run build:check
eas deploy --environment production
```

Test the preview URL printed by EAS before promoting that same deployment:

```powershell
eas deploy:alias --prod --id=DEPLOYMENT_ID
```

The production alias stays the same across deployments. Re-export after changing
code or public environment variables. EAS Hosting is separate from native EAS
Update; the native `updates.enabled` setting does not disable web deployments.

## Routing and SQLite

Keep `expo.web.output` set to `server` so the exported route manifest lets EAS
resolve dynamic match, tournament, and player URLs. Static-only hosting returned
404 responses for these URLs even though bracket-named HTML files were exported.
The `expo-router` plugin sets `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: credentialless` for browser SQLite. The export
includes the route configuration in `dist/server/_expo/routes.json`; deploy the
entire `dist` export, including both its `client` and `server` directories.

Web SQLite is an in-memory cache. Cloud synchronization remains necessary for
durable web scoring; do not assume native offline persistence on web.

## Authentication and acceptance checks

Add the deployed origin's authentication destinations to Supabase Authentication
URL Configuration: `/`, `/onboarding`, `/reset-password`, and `/account`. Account
for the optional `returnTo` query parameter on sign-in and onboarding links. Keep
existing native callback entries. A preview URL needs its own allowed callbacks
if email authentication is tested before production promotion.

Verify:

- The home page and login page render without JavaScript or SQLite errors.
- A direct match or tournament URL still works after a browser refresh.
- Sign-in, email confirmation, magic links, and password reset complete.
- Cloud scores load and scoring changes synchronize using a designated test match.
- Uploaded images and public score pages load on desktop and mobile browsers.

Tournament share links currently use `sportstageapp.com`. Publishing to Expo
does not redirect those links automatically.

References: [EAS Hosting](https://docs.expo.dev/eas/hosting/get-started/),
[server headers](https://docs.expo.dev/router/web/server-headers/),
[deployment promotion](https://docs.expo.dev/eas/hosting/deployments-and-aliases/).
