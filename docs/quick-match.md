# Quick match

Quick match is an optional first step of cricket match setup (**Start a match → Cricket**). The organiser types two teams with player names and, if known, Indian mobile numbers, then continues through the normal steps. **Skip** goes straight to existing teams. When both teams are filled in, the team picker is skipped; a team left empty is picked there from existing teams. Each side needs at least two players, and the sides may have different sizes. Tournament fixtures do not show this step.

## What happens to the numbers

1. `save_quick_match_teams` stores the teams, players and numbers. Numbers are kept in `app_private.quick_match_contacts` and are never returned to clients.
2. Nothing is done with a number until the match starts. A trigger on `matches` then queues the players in the two lineups.
3. Every minute pg_cron calls the `quick-match-accounts` Edge Function, which handles each number:

| Situation | Result |
| --- | --- |
| An account verified this number | Linked |
| One account lists it as contact phone | Linked. If another account later verifies the number, the link moves there |
| Several accounts list it | Linked only if exactly one has the same name. Otherwise it waits until someone verifies the number |
| No account | An account is created. The player signs in later with the phone OTP. No message is sent |

A typed name that differs from the account name is saved in `account_aliases`. Only the account owner sees it (Account → Edit identity). The scorecard keeps the typed name.

Players without a number can play, but their stats are not linked. An organiser can add at most 200 new numbers a day. Deleting an account also deletes its stored numbers.

## Release status

Live in production since 16 December 2026: migration `20261218090000`, the `quick-match-accounts` function and the web app (source `13434bc`). Do not edit the migration any more; add a new one. It was released before the YouTube migration `20261217090000`, which therefore needs `supabase db push --include-all` later.

The worker needs the function secret `QUICK_MATCH_ACCOUNTS_SECRET` and the Vault secrets `quick_match_accounts_url` and `quick_match_accounts_secret` (same value). The job is `sportstage-quick-match-accounts` in `cron.job`. If any of these is missing, matches still work and numbers stay queued.

The automated tests use a fake Auth API. Confirm account creation and the first OTP sign-in with a real test number.

Failed numbers retry with increasing delays, up to 8 attempts, then become `FAILED` (`last_error` holds the error code). Starting another match with the player queues them again.
