# SportStage iOS launch

Candidate version **2.0.1**, bundle ID `com.vcreativestudio.sportstage`. EAS manages the build number. Production uses the Expo SDK 54 image with Xcode 26 and the iOS 26 SDK. Apple has required this SDK or later for uploads since April 28, 2026. [Apple SDK requirement](https://developer.apple.com/news/upcoming-requirements/?id=04282026a) · [Expo build images](https://docs.expo.dev/build-reference/infrastructure/)

The Expo config generates the `sportstage` URL scheme and declares photo access for profile, team, tournament, sponsor and match-moment uploads. The camera and microphone usage prompts are disabled because the app selects existing photos and uses audio for playback. The app icon is an opaque 1024 × 1024 PNG. The release includes iPad support.

19 November 2026 verification: Expo config introspection confirmed the scheme, bundle ID and photo permission, with no camera or microphone usage descriptions. Lint, TypeScript, environment and architecture checks passed, and Expo exported the iOS Hermes bundle. All 1,007 tests passed with two workers after a worker timeout in the initial run. The production support and privacy pages responded, and hosted signup, email change, sign-in and recovery templates use Supabase's confirmation URL. Apple device testing is pending. [EAS simulator build](https://expo.dev/accounts/vcreativestudio/projects/sportstage/builds/197da1d6-08ea-417b-a506-1161eb75fde8)

## Build and TestFlight

1. In the correct Apple Developer team, confirm the bundle ID and its capabilities, then connect an Apple Developer account through `eas credentials --platform ios` to configure the distribution certificate and App Store provisioning profile. The first non-interactive attempt stopped at setup and produced no signed build. It advanced the remote build number from 3 to 4, so the next attempt may use a higher number.
2. Run `eas build --platform ios --profile production` for the signed candidate. The `ios-simulator` profile uses the same production environment and Xcode image for an unsigned native compilation check. Use a Mac with Xcode to install the simulator build. Verify the signed archive's SDK, capabilities, privacy manifests and permission descriptions before uploading.
3. Select or create the SportStage app in App Store Connect under the same bundle ID. Confirm version, app SKU, distribution regions and export compliance. Confirm the encryption declaration for the final archive before setting `ITSAppUsesNonExemptEncryption` or answering the App Store Connect questionnaire. [Apple export compliance](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/)
4. Upload the exact signed build to App Store Connect and run internal TestFlight. Include an iPhone and iPad in the test pass and capture screenshots from the app for both supported device families. [Apple screenshot specifications](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/)

## Release gates

| Area | Check before submission |
| --- | --- |
| Authentication | Test new email signup and confirmation, phone linking, email/password login, email sign-in links, voice-call login, recovery, sign-out and session restore. Use approved test recipients. The hosted redirect list already includes `sportstage://**`. The hosted default site URL is `http://localhost:3000`, so also verify that every email template honors the requested redirect and never sends testers to localhost. |
| Links and sharing | Test opening a tournament banner and exporting the card from the native share sheet. The published banner uses `sportstageapp.expo.app` and opens the web app. The configured iOS associated domain `sportstageapp.com` returned HTML at the Apple association endpoint. Publish a valid association file with the Apple application identifier and test an installed build before advertising universal links. |
| Match Moments moderation | Reporting and organiser removal exist. Add and verify filtering before publication and a way for users to block abusive accounts before submitting with Match Moments enabled. Confirm who monitors incoming reports and how they respond. [Apple App Review guideline 1.2](https://developer.apple.com/app-store/review/guidelines/#user-generated-content) |
| Account deletion | Find the in-app deletion flow under Account & privacy and test with a disposable account. Verify deletion, session cleanup and the explanation of any retained match records. [Apple account deletion guidance](https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion/) |
| Core use | On iPhone and iPad, open Cricket and the other advertised sports, create or join a test tournament, verify approval in My tournaments, score a match, recover from interrupted connectivity, open a live scoreboard, upload a photo and confirm that declining photo access leaves other tasks usable. |
| Store details | Complete app privacy, age rating, availability, review contact, screenshots, export compliance, support and privacy URLs. Map actual collected data and purposes for account details, identifiers, photos, comments, venues, registrations and any third-party services. Compare with the final archive privacy report and the live policy before publishing the disclosures. |
| Reviewer access | Prepare an active account with completed onboarding and populated sample tournament data. Supply email and password securely in App Store Connect so review can reach the core features without receiving a call. Use SportStage's existing email and linked phone methods. The app uses first-party account login, so this alone does not trigger Apple's requirement for an alternative to third-party social login. [App Review guidelines](https://developer.apple.com/app-store/review/guidelines/) |

## App Store copy draft

**Name** SportStage  
**Subtitle** Live scores and tournaments  
**Primary category** Sports  
**Support** https://sportstageapp.expo.app/support  
**Privacy** https://www.sportstageapp.com/privacy

> Organise tournaments, find your next match and follow live scores with SportStage. Explore Cricket tournaments, request a place when player registration is open, and track the organiser’s decision in My applications. Approved tournaments appear in My tournaments, where you can open teams, fixtures, standings and results.
>
> Score matches and share tournament cards with your team. SportStage also supports Badminton, Tennis, Padel, Table Tennis and Pickleball. Available scoring and competition features vary by sport.

Suggested screenshot sequence: live scores, tournament fixtures, player application, My tournaments, score entry. Capture the final TestFlight interface with demo data and avoid real account details and OTPs.

Reviewer notes draft: Sign in using the email and password supplied in App Review Information. Open Cricket and tap Explore to find the demo tournament. My cricket contains your tournaments and applications. The app can also sign in using a linked Indian phone number through a voice call. Use the supplied email credentials for review.
