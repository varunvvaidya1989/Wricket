# SportStage Instagram autopilot

Automated Instagram marketing for SportStage. Photos, carousels, Reels and Stories in `media/` are published to Instagram on a schedule through the official Instagram API. Each post goes out with a caption, hashtags and alt text written around search keywords.

This package stands alone. It does not use the older `marketing/sportstage-launch-2026` pack.

```
content/      campaign.json (copy, keywords, hashtags), keywords.json, renderer that makes the media
media/        the publishing queue: posts/, reels/, stories/, carousels/<set>/
src/          scheduler, media library, Supabase upload, Instagram API client, CLI
state/        published.json: what has gone out (committed so automation never double-posts)
test/         node --test suite
```

## What's in the queue

18 new items, about 2.5 weeks of posting on the default schedule:

| Kind | Count | Notes |
| --- | --- | --- |
| Feed photos | 8 | 1080×1350 JPEG. Keyword headline on the image, caption and alt text |
| Carousels | 2 | 5 slides each: *badminton rules* and *how to run a weekend cricket tournament* |
| Reels | 4 | 1080×1920, 12 s, 30 fps H.264 + AAC with an original synthesised beat, plus a cover image |
| Stories | 4 | Reply-to-story prompts (the API can't add stickers) |

Run `npm run plan` to see the order and the date each item will be published.

## How it reaches more people

- **Keywords before hashtags.** Instagram search reads captions, on-image text and alt text. Each post uses one search phrase in all three places, for example *cricket scoring app*, *box cricket*, *badminton rules*, *pickleball scoring*, *tournament management app*. The keyword bank, with a suggested profile name and bio, is in `content/keywords.json`.
- **5 hashtags maximum** (Instagram's cap): `#SportStage` + 2 niche + 2 broad. The tests enforce this.
- **Formats that travel.** Reels get the most non-follower reach. Rules carousels and explainers earn saves. CTAs ask people to *save*, *send to your team* and *tag* someone, which are the strongest reach signals.
- **Collaborators and locations.** Add `<name>.json` next to a post (or `meta.json` in a carousel folder):
  `{ "collaborators": ["yourclubhandle"], "locationId": "<facebook place id>" }`. The post then shows on the collaborator's profile too.
- **Evening slots for India.** Defaults: 19:00 Mon/Wed/Fri, 20:30 Tue/Thu, 10:00 Sat/Sun (IST). Change them in `autopilot.config.json`.

No tool can guarantee reach. Check Insights after 2–3 weeks, then post more of whatever earns saves and shares.

## One-time setup

1. **Instagram account.** Switch it to a Professional (Business or Creator) account.
2. **Meta app.** At developers.facebook.com, create an app, add the **Instagram API with Instagram Login** product, and add your account as an Instagram tester. Generate a token with `instagram_business_basic` and `instagram_business_content_publish`. Copy the long-lived token and the Instagram user id.
3. **Public media hosting.** Instagram downloads media from a URL. Give the Supabase project URL and service-role key, and the CLI creates a public `marketing-media` bucket and uploads each file before publishing. Anything uploaded is public, so only put marketing media there. Alternatively, host `media/` yourself and set `MEDIA_BASE_URL`.
4. Copy `.env.example` to `.env` and fill it in. Then:

```sh
cd packages/sportstage-instagram-autopilot
npm run check      # verifies the token, account, publishing quota and storage bucket
npm run dry-run    # shows what the next due slot would publish
```

## Running it automatically

**GitHub Actions (recommended):** `.github/workflows/instagram-autopilot.yml` runs at each slot (plus a backup run) and publishes the next item. It then commits `state/published.json` so nothing is posted twice. Add the repository secrets `IG_ACCESS_TOKEN`, `IG_USER_ID`, `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Commit `media/`. Use **Run workflow** (dry run is on by default) to test it. If you change the slots, update the cron lines too.

**Or on this PC:** create a Windows Task Scheduler task that runs every hour:
`node "<repo>\mobile\packages\sportstage-instagram-autopilot\src\cli.mjs" run`

Every run publishes **at most one item per slot**. A slot missed by more than `graceHours` (default 6) is skipped, so an outage never dumps a backlog at once.

**Token renewal:** long-lived tokens last 60 days. Run `npm run refresh-token` monthly and update the secret.

## Commands

| Command | What it does |
| --- | --- |
| `npm run plan` | Queue with scheduled times |
| `npm run run` / `npm run dry-run` | Publish the next item if a slot is due (dry run: no upload, no post) |
| `npm run post -- <name>` | Publish one item now, e.g. `npm run post -- 050-badminton-rules` |
| `npm run check` | Credentials, quota and storage check |
| `npm run refresh-token` | Extend the Instagram token |
| `npm run render` | Re-render all media from `content/campaign.json` (`-- --only <name>`, `-- --images-only`) |
| `npm test` | Scheduler, library, API client and content checks |

## Adding your own photos and videos

Real match photos and clips usually beat graphics, so add them whenever you can:

- `media/posts/195-sunday-league.jpg` + `195-sunday-league.txt` (caption) + `195-sunday-league.alt.txt`
- `media/reels/205-final-over.mp4` (9:16, 3–90 s, H.264/AAC) + optional `205-final-over.cover.jpg`
- `media/carousels/215-tournament-day/01.jpg … 10.jpg` + `caption.txt`
- `media/stories/225-poll.jpg`

The number prefix sets the queue order. Photos must be **JPEG**, because the API rejects PNG. Posts without a caption file use the rotating templates in `autopilot.config.json`. Items are tracked by content hash, so renaming a published file won't post it again.

To make new branded graphics, add entries to `content/campaign.json` and run `npm run render`. Rendering uses Playwright from the app's `node_modules` (run `npm install` in `mobile/`) and `mp4-muxer` from this package (run `npm install` here once).

## Limits of the Instagram API

- Story stickers (polls, questions, links), music from Instagram's library, and trending audio can't be added by the API. The Reels carry their own original music. To use trending audio, post that Reel by hand.
- Stories don't show captions. Collaborators and locations don't apply to Stories.
- Instagram enforces a rolling 24-hour publishing quota per account. `npm run check` shows usage.

## Content notes

- Scores and brackets in graphics are illustrative and labelled as such. Rules content follows the BWF (badminton), ITTF (table tennis), USA Pickleball (traditional scoring) and FIP (padel) rules.
- Sport photos are the app's bundled Pexels images (`assets/sportstage/sports/SOURCES.md`, Pexels License, commercial use allowed).
- CTAs say "Follow for launch updates", with no store, pricing or availability claims. Once the app is live in a store, update `campaign.json` and the profile bio, then re-render.
