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
