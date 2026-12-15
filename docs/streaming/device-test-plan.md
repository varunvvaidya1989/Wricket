# Stage 1 live streaming pilot

Use a staging build with live video and score broadcast enabled, a staging Supabase project, and Cloudflare Stream configured as described in [backend setup](backend-setup.md). Prepare a scorer, an organiser who can publish, a platform admin, an authorised viewer, and a guest. Use test matches and consenting participants.

Cover about 10 Android models across low, mid, and high tiers, including Samsung, Pixel, and at least two other vendors represented in the user base. Cover two iPhones across the oldest supported and a recent generation. Record the model, OS, app build, network, and whether the phone was a publisher or viewer. Run at least 30 minutes on 4G per phone and include Wi-Fi handoffs. Use supported publishing platforms and test viewing on the rest.

| Flow | Pass criteria |
| --- | --- |
| Start and watch | The active stream appears to eligible viewers. Video is upright, audio is intelligible, and there are no keyframe or sustained playback errors. Record startup and playback delay along with battery and heat observations. |
| Score during playback | Confirm the score bar, cards, and commentary after a normal ball, an extra, a wicket, an undo, and an innings change. Verify a foregrounded viewer catches up and healthy delivery does not reload the entire match per ball. |
| Reconnect | Switch Wi-Fi to mobile data, briefly lose the publisher connection, and background and resume the viewer. The publisher reconnects within the grace period or the expired session stops cleanly. The viewer catches up without reopening the match. |
| Playback access | Check live and replay as an authorised viewer and as a guest or unrelated account. Private playback requires a current signed URL. Check renewal and confirm that guest access to public streams follows the tournament settings. |
| Report and stop | Submit a report, then end the stream as a platform admin. Confirm playback and publishing stop, a new attempt for the match is blocked, and it can start again after support clears the takedown. |
| Allowance | Use a low staging allowance. Confirm the publisher receives its usage, a new stream is denied at zero remaining minutes, and the sweep ends a stream beyond the configured grace. |
| Flags off | Open and score a match with both flags off. Verify scoring, live lists, and the original update path work. |

Track Supabase Realtime usage and Cloudflare delivered minutes during the pilot. Record failures with timestamps and stream or match IDs. Keep ingest keys and signed playback URLs out of the report.

# Badminton v1

Requirements: [badminton live video](badminton-streaming-requirements.md). Use a streaming-profile build with live video on, the racquet migration applied to staging, and stream-create, stream-credentials and stream-end redeployed after it (the functions now read `sport_scoring_match_id`). Prepare a PUBLIC competition that is LIVE, a PRIVATE competition, and a friendly, each with a LIVE badminton match. Accounts: the competition owner, an organiser, the match's fixture official, a player of the match, an unrelated signed-in user, and a signed-out guest. The scoring phone and the streaming phone are separate devices.

Cover at least 3 Android phones (one low, one mid, one high tier; at least one Samsung) as publishers and 2 iPhones as viewers. Record the model, OS, build, network (venue Wi-Fi or 4G, measured upload) and the hall: lighting, ceiling height, where the phone stood. Indoor halls often have weak mobile signal, so run every publisher test once on venue Wi-Fi and once on 4G.

| Flow | Setup | Pass criteria |
| --- | --- | --- |
| Framing | Landscape, tripod raised 2–3 m behind one baseline, centred. Follow the on-screen framing tips. | The whole court and about 2 m above the net are in frame, including high clears and both back lines. No digital zoom. Other courts and bystanders stay mostly out of shot. Screenshot the preview and one live frame from a viewer. |
| Standard 720p 30 fps | Android publisher, 45 minutes, Wi-Fi then 4G. | No `ERR_GOP_OUT_OF_RANGE`, level picture, intelligible audio, reconnect within the grace on a Wi-Fi to 4G handoff. Record startup time, viewer delay and battery used. |
| Smooth 720p 60 fps (Android) | Confirm Wi-Fi on the Go live screen, pick Smooth 60 fps, 30 minutes of fast rallies. | Smooth 60 is offered only after Wi-Fi is confirmed and is never preselected. The shuttle is visibly smoother than in a 30 fps clip of the same rally. Upload stays at about 4 Mbps without sustained drops. Then turn Wi-Fi off: the stream switches to Standard 720p within seconds and keeps going. Repeated drops or sustained low bitrate also step down to Standard, never to anything above it. |
| Smooth 60 on iPhone | Open Go live on an iPhone on Wi-Fi. | Smooth 60 fps is not offered at all (disabled until an iPhone device test passes). |
| Heat | Smooth 60 for 30 minutes in a warm hall, phone in its case, screen on. Record the thermal state every 5 minutes. | At "warm" Smooth 60 steps down to Standard; at "hot" any profile steps down. The phone never shuts the camera or the app down. Record surface temperature and battery at the end. |
| Guest watch | Signed out, open Live, tap WATCH on the badminton card of the PUBLIC competition match. Repeat with a deep link to `/badminton/match/<id>/watch`. | The watch page plays the video with the headline score bar (games and current points, no serve dot). "Sign in for the full scorecard" leads to sign-in and back to the match feed. For the PRIVATE competition, the friendly, a TOURNAMENT stream or a match without a stream, the guest sees the neutral "No live video" with no hint that a stream exists, and no WATCH button on the card. |
| Signed-in watch | The unrelated user and the match player open the match feed, watch tab. | The player sees PUBLIC and TOURNAMENT streams; the unrelated user only PUBLIC ones of a competition it can read. The friendly stream is visible to its creator and players only. |
| Spoiler delay | Viewer on the watch tab next to the scorer's phone. Score 10 quick rallies, one undo and one correction; include a game point and the 11-point interval. | The score bar, the score panel and the rally list change no earlier than the same rally is seen in the video, and in order (no skipped-back flashes). The undo and the correction also appear only after the delay. "Show live score" shows the live score at once; turning it off holds it back again. Pausing the video holds the score. Record the measured delay. |
| Report "Not this match" | Signed-in viewer opens the report sheet on a badminton stream. | The reasons show "Not this match" (not "Not cricket"). The report is accepted once; a second report from the same viewer is ignored. Guests see no report button. A cricket stream still shows "Not cricket". |
| Go live entry and end | Scorer's phone: Match controls in the badminton score screen. Streaming phone: Go live, then End stream. | "Go live" appears in Match controls only for badminton with live video on, not in spectator mode and not after the match is complete; other racquet sports show nothing. A friendly offers only "Match players"; a PUBLIC competition defaults to Public; a PRIVATE one to Competition members. End stream stops publishing and viewers see the stream end. Back returns to the badminton score screen. |
| Flags off | Production-like build with live video off. | Badminton scoring, the match feed, the live lists and Matches look and behave as before: no video badges, no WATCH, no Go live. A deep link to `/badminton/match/<id>/watch` shows only "No live video". |

Record every failure with the time, match and stream id. Keep ingest keys and signed playback URLs out of the notes.
