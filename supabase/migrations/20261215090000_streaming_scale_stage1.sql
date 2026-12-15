-- Live video and live score, scaling stage 1 (docs/streaming/scaling-plan.md).
-- 1. Live score fan-out over Realtime Broadcast (lib/live/matchFeedContract.ts).
-- 2. Spend controls: billing owner, monthly minutes allowance, usage maths.
-- 3. Moderation and operations: why/when a stream ended, provider errors,
--    viewer reports, platform admins, an ops view.
-- 20261214100000_match_streams.sql is applied to production and is not edited;
-- this migration only adds to it (and replaces request_stream_sweep()).

-- ---------------------------------------------------------------------------
-- match_streams: billing owner, end reason, provider errors
-- ---------------------------------------------------------------------------

alter table public.match_streams
  -- The account whose minutes the stream uses: the tournament owner, or the
  -- creator of a friendly. Always set by trigger from the match.
  add column billing_owner_id uuid references public.profiles(id) on delete set null,
  -- Contract StreamEndReason. Client-selectable.
  add column end_reason text check (end_reason in ('USER', 'ADMIN', 'ALLOWANCE', 'EXPIRED', 'PROVIDER')),
  -- Server only: free-text reason given by a platform admin, and who ended it.
  add column end_note text check (end_note is null or char_length(end_note) <= 500),
  add column ended_by uuid references public.profiles(id) on delete set null,
  add column moderation_cleared_at timestamptz check (moderation_cleared_at is null or end_reason is not distinct from 'ADMIN'),
  -- Server only: last Cloudflare live_input.errored code and time.
  add column last_error_code text check (last_error_code is null or last_error_code ~ '^[A-Z0-9_]{1,64}$'),
  add column last_error_at timestamptz;

create function app_private.stream_billing_owner(p_match_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select coalesce(t.created_by, m.created_by)
  from public.matches m
  left join public.tournaments t on t.id = m.tournament_id
  where m.id = p_match_id
$$;
revoke all on function app_private.stream_billing_owner(uuid) from public, anon, authenticated;
grant execute on function app_private.stream_billing_owner(uuid) to service_role;

update public.match_streams s
set billing_owner_id = app_private.stream_billing_owner(s.match_id),
    end_reason = case s.status when 'ENDED' then 'USER' when 'FAILED' then 'PROVIDER' end;

alter table public.match_streams
  add constraint match_streams_end_reason_when_terminal
  check ((status in ('ENDED', 'FAILED')) = (end_reason is not null));

-- billing_owner_id is always derived from the match, never taken from the
-- writer. end_reason defaults for writers that do not set it (e.g. functions
-- deployed before this migration): ENDED -> USER, FAILED -> PROVIDER.
create function app_private.prepare_match_stream()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.billing_owner_id := app_private.stream_billing_owner(new.match_id);
  end if;
  if new.status in ('ENDED', 'FAILED') then
    new.end_reason := coalesce(new.end_reason, case new.status when 'FAILED' then 'PROVIDER' else 'USER' end);
  else
    new.end_reason := null;
  end if;
  return new;
end
$$;
revoke all on function app_private.prepare_match_stream() from public, anon, authenticated;
create trigger match_streams_prepare before insert or update on public.match_streams
  for each row execute function app_private.prepare_match_stream();

create index match_streams_billing_owner_idx on public.match_streams(billing_owner_id, started_at)
  where billing_owner_id is not null;
create index match_streams_created_by_idx on public.match_streams(created_by, created_at desc);

-- An admin takedown retains the match's slot until support clears the block.
-- Keeping both states in one index also closes the race with concurrent creates.
create unique index match_streams_one_active_or_blocked_per_match on public.match_streams(match_id)
  where status in ('CREATED', 'LIVE', 'RECONNECTING')
    or (end_reason = 'ADMIN' and moderation_cleared_at is null);
drop index public.match_streams_one_active_per_match;

-- end_reason joins the client-selectable contract columns (streamApi selects it).
grant select (end_reason) on public.match_streams to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Minutes allowance (contract STREAM_LIMITS.defaultMonthlyMinutes = 600,
-- budgetGraceMinutes = 5; supabase/functions/_shared/streaming/constants.mjs).
-- ---------------------------------------------------------------------------

create table app_private.stream_allowances (
  account_id uuid primary key references public.profiles(id) on delete cascade,
  monthly_minutes integer not null check (monthly_minutes >= 0),
  note text,
  updated_at timestamptz not null default now()
);
revoke all on app_private.stream_allowances from public, anon, authenticated;
grant select, insert, update, delete on app_private.stream_allowances to service_role;

create function app_private.stream_allowance_minutes(p_account_id uuid)
returns integer language sql stable security definer set search_path = '' as $$
  select coalesce((select a.monthly_minutes from app_private.stream_allowances a where a.account_id = p_account_id), 600)
$$;

-- Minutes the account's streams were live in the UTC calendar month containing
-- p_at: from started_at to coalesce(ended_at, p_at), clipped to the month.
create function app_private.stream_minutes_used(p_account_id uuid, p_at timestamptz default now())
returns numeric language sql stable security definer set search_path = '' as $$
  with period as (
    select date_trunc('month', p_at at time zone 'UTC') at time zone 'UTC' as starts,
           (date_trunc('month', p_at at time zone 'UTC') + interval '1 month') at time zone 'UTC' as ends
  )
  select coalesce(sum(greatest(0::numeric, extract(epoch from (
    least(coalesce(s.ended_at, p_at), p_at, period.ends) - greatest(s.started_at, period.starts)
  )))), 0) / 60
  from public.match_streams s, period
  where s.billing_owner_id = p_account_id
    and s.started_at is not null
    and s.started_at < period.ends
    and coalesce(s.ended_at, p_at) > period.starts
$$;

revoke all on function app_private.stream_allowance_minutes(uuid), app_private.stream_minutes_used(uuid, timestamptz)
  from public, anon, authenticated;

-- Service-role RPCs for the stream-* functions (not callable by clients).
create function public.get_stream_billing_owner(p_match_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select app_private.stream_billing_owner(p_match_id)
$$;

create function public.get_stream_usage(p_billing_owner_id uuid)
returns table (allowance_minutes integer, used_minutes integer, remaining_minutes integer, period_ends_at timestamptz)
language sql stable security definer set search_path = '' as $$
  with usage as (
    select app_private.stream_allowance_minutes(p_billing_owner_id) as allowance,
           ceil(app_private.stream_minutes_used(p_billing_owner_id))::integer as used
  )
  select allowance, used, greatest(allowance - used, 0),
         (date_trunc('month', now() at time zone 'UTC') + interval '1 month') at time zone 'UTC'
  from usage
$$;

-- Active streams whose billing account is past its allowance plus the grace.
create function public.list_over_budget_streams(p_limit integer)
returns setof uuid language sql stable security definer set search_path = '' as $$
  select s.id from public.match_streams s
  where s.status in ('LIVE', 'RECONNECTING') and s.billing_owner_id is not null
    and app_private.stream_minutes_used(s.billing_owner_id) > app_private.stream_allowance_minutes(s.billing_owner_id) + 5
  order by s.started_at nulls last, s.id
  limit greatest(1, least(coalesce(p_limit, 100), 500))
$$;

revoke all on function public.get_stream_billing_owner(uuid), public.get_stream_usage(uuid), public.list_over_budget_streams(integer)
  from public, anon, authenticated;
grant execute on function public.get_stream_billing_owner(uuid), public.get_stream_usage(uuid), public.list_over_budget_streams(integer)
  to service_role;

-- The sweep pre-check also wakes up for streams past their allowance.
create or replace function app_private.request_stream_sweep()
returns void language plpgsql security definer set search_path = '' as $$
declare
  sweep_url text;
  sweep_secret text;
begin
  if not exists (
    select 1 from public.match_streams s
    where (s.status = 'RECONNECTING' and s.status_changed_at < now() - interval '3 minutes')
      or (s.status = 'CREATED' and s.created_at < now() - interval '15 minutes')
      or (s.status in ('CREATED', 'LIVE', 'RECONNECTING') and s.started_at < now() - interval '360 minutes')
  ) and not exists (select 1 from public.list_over_budget_streams(1)) then
    return;
  end if;
  select decrypted_secret into sweep_url from vault.decrypted_secrets where name = 'stream_sweep_url';
  select decrypted_secret into sweep_secret from vault.decrypted_secrets where name = 'stream_sweep_secret';
  if sweep_url is null or sweep_secret is null then return; end if;
  perform net.http_post(
    url := sweep_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || sweep_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
end
$$;
revoke all on function app_private.request_stream_sweep() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Moderation: viewer reports and platform admins
-- ---------------------------------------------------------------------------

create table public.stream_reports (
  id uuid primary key default gen_random_uuid(),
  stream_id uuid not null references public.match_streams(id) on delete cascade,
  reporter_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  reason text not null check (reason in ('INAPPROPRIATE', 'NOT_CRICKET', 'PRIVACY', 'COPYRIGHT', 'OTHER')),
  details text check (details is null or char_length(details) <= 500),
  created_at timestamptz not null default now(),
  -- Server only: set by moderators when handled.
  resolved_at timestamptz,
  resolved_by uuid references public.profiles(id) on delete set null,
  constraint stream_reports_one_per_reporter unique (stream_id, reporter_id)
);
create index stream_reports_open_idx on public.stream_reports(stream_id) where resolved_at is null;

-- A report may be filed only by someone who can see the stream.
create function app_private.can_report_match_stream(p_stream_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and exists (
    select 1 from public.match_streams s
    where s.id = p_stream_id and app_private.can_view_match_stream(s.match_id, s.visibility)
  )
$$;
revoke all on function app_private.can_report_match_stream(uuid) from public, anon, authenticated;
grant execute on function app_private.can_report_match_stream(uuid) to authenticated;

alter table public.stream_reports enable row level security;
-- Insert only. reporter_id is not insertable: it always defaults to
-- auth.uid(), and the policy checks it as well. streamApi.report upserts with
-- ON CONFLICT (stream_id, reporter_id) DO NOTHING. Postgres requires SELECT
-- privilege on the conflict target columns and then also checks the new row
-- against SELECT policies, so a reporter may select exactly those two columns
-- of their own reports (which streams they reported) and nothing else. Reason,
-- details and other people's reports stay hidden. No update/delete.
revoke all on public.stream_reports from public, anon, authenticated;
grant insert (stream_id, reason, details), select (stream_id, reporter_id) on public.stream_reports to authenticated;
grant select, insert, update, delete on public.stream_reports to service_role;

create policy stream_reports_insert_viewer on public.stream_reports
  for insert to authenticated
  with check (reporter_id = (select auth.uid()) and app_private.can_report_match_stream(stream_id));
create policy stream_reports_select_own_for_upsert on public.stream_reports
  for select to authenticated
  using (reporter_id = (select auth.uid()));

create table app_private.platform_admins (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  note text,
  created_at timestamptz not null default now()
);
revoke all on app_private.platform_admins from public, anon, authenticated;
grant select on app_private.platform_admins to service_role;

create function app_private.is_platform_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and exists (select 1 from app_private.platform_admins a where a.user_id = auth.uid())
$$;
-- stream-admin-end calls this with the caller's JWT.
create function public.is_stream_platform_admin()
returns boolean language sql stable security invoker set search_path = '' as $$
  select app_private.is_platform_admin()
$$;
revoke all on function app_private.is_platform_admin(), public.is_stream_platform_admin() from public, anon, authenticated;
grant execute on function app_private.is_platform_admin(), public.is_stream_platform_admin() to authenticated;

-- Ops view (service role / SQL editor only): active streams, minutes, reports, errors.
create view app_private.stream_ops as
select
  s.id as stream_id,
  s.match_id,
  m.tournament_id,
  m.status::text as match_status,
  s.status,
  s.visibility,
  s.created_by,
  s.billing_owner_id,
  s.created_at,
  s.started_at,
  case when s.started_at is null then 0
    else round(extract(epoch from (now() - s.started_at)) / 60, 1) end as minutes_live,
  case when s.billing_owner_id is null then null
    else round(app_private.stream_minutes_used(s.billing_owner_id), 1) end as owner_minutes_used,
  case when s.billing_owner_id is null then null
    else app_private.stream_allowance_minutes(s.billing_owner_id) end as owner_allowance_minutes,
  (select count(*) from public.stream_reports r where r.stream_id = s.id and r.resolved_at is null) as open_reports,
  s.last_error_code,
  s.last_error_at
from public.match_streams s
join public.matches m on m.id = s.match_id
where s.status in ('CREATED', 'LIVE', 'RECONNECTING');
revoke all on app_private.stream_ops from public, anon, authenticated;
grant select on app_private.stream_ops to service_role;

-- ---------------------------------------------------------------------------
-- Live score fan-out over Realtime Broadcast (lib/live/matchFeedContract.ts)
-- One message per change on the private topic match-feed:<match_id>; status
-- changes of PUBLIC matches also on live-matches. Receiving follows the
-- match's read rules; clients can never send on these topics.
-- ---------------------------------------------------------------------------

create function app_private.is_match_feed_topic(p_topic text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(p_topic = 'live-matches' or p_topic like 'match-feed:%', false)
$$;

-- Security INVOKER on purpose: a viewer may receive match-feed:<id> exactly
-- when the matches row is visible to them under its own RLS, which today
-- grants the same audience as match_events/match_snapshots (PUBLIC matches
-- for everyone incl. guests; every match for signed-in users). The body must
-- not reference app_private: anon has no USAGE on it.
create function app_private.can_receive_match_feed(p_topic text)
returns boolean language sql stable security invoker set search_path = '' as $$
  select case
    when p_topic = 'live-matches' then true
    when p_topic is null
      or p_topic !~ '^match-feed:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then false
    else exists (select 1 from public.matches m where m.id = substr(p_topic, 12)::uuid)
  end
$$;

revoke all on function app_private.is_match_feed_topic(text), app_private.can_receive_match_feed(text)
  from public, anon, authenticated;
grant execute on function app_private.is_match_feed_topic(text), app_private.can_receive_match_feed(text)
  to anon, authenticated;

-- Sends one broadcast. Never raises: a Realtime problem must not fail scoring.
create function app_private.send_match_feed(p_topic text, p_event text, p_payload jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send(p_payload, p_event, p_topic, true);
exception when others then
  raise warning 'match feed broadcast failed (% on %): %', p_event, split_part(p_topic, ':', 1), sqlstate;
end
$$;

create function app_private.feed_int(p_value jsonb)
returns integer language sql immutable set search_path = '' as $$
  select case
    when jsonb_typeof(p_value) = 'number' and abs(p_value::text::numeric) < 2000000000 then trunc(p_value::text::numeric)::integer
    when jsonb_typeof(p_value) = 'string' and (p_value #>> '{}') ~ '^-?[0-9]{1,9}$' then (p_value #>> '{}')::integer
    else 0
  end
$$;

create function app_private.broadcast_match_event()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  begin
    if tg_op = 'DELETE' then
      -- A deleted match has no remaining viewers to resync.
      if not exists (select 1 from public.matches where id = old.match_id) then return null; end if;
      perform app_private.send_match_feed('match-feed:' || old.match_id, 'event_removed',
        jsonb_build_object('matchId', old.match_id, 'id', old.id, 'sequence', old.sequence));
    else
      perform app_private.send_match_feed('match-feed:' || new.match_id, 'event',
        jsonb_build_object('matchId', new.match_id, 'event', jsonb_build_object(
          'id', new.id, 'match_id', new.match_id, 'sequence', new.sequence, 'kind', new.kind::text,
          'payload', new.payload, 'created_at', new.created_at, 'client_event_id', new.client_event_id)));
    end if;
  exception when others then
    raise warning 'match feed event broadcast failed: %', sqlstate;
  end;
  return null;
end
$$;

create function app_private.broadcast_match_snapshot()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old is not distinct from new then return null; end if;
  begin
    perform app_private.send_match_feed('match-feed:' || new.match_id, 'snapshot', jsonb_build_object(
      'matchId', new.match_id,
      'inningsId', nullif(new.scoreboard ->> 'innings_id', ''),
      'runs', app_private.feed_int(new.scoreboard -> 'total_runs'),
      'wickets', app_private.feed_int(new.scoreboard -> 'total_wickets'),
      'legalBalls', app_private.feed_int(new.scoreboard -> 'legal_balls'),
      'latestSequence', new.latest_sequence,
      'updatedAt', new.updated_at));
  exception when others then
    raise warning 'match feed snapshot broadcast failed: %', sqlstate;
  end;
  return null;
end
$$;

-- Only match-level changes (status, result, toss, teams, rules, visibility);
-- never current_sequence, which moves on every ball.
create function app_private.broadcast_match_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  message jsonb;
begin
  begin
    message := jsonb_build_object('matchId', new.id, 'status', new.status::text, 'updatedAt', now());
    if tg_op = 'INSERT' then
      if new.visibility::text = 'PUBLIC' then
        perform app_private.send_match_feed('live-matches', 'match', message);
      end if;
      return null;
    end if;
    if old.status is distinct from new.status or old.result is distinct from new.result
      or old.toss_winner_team_id is distinct from new.toss_winner_team_id or old.toss_choice is distinct from new.toss_choice
      or old.team_a_id is distinct from new.team_a_id or old.team_b_id is distinct from new.team_b_id
      or old.rules is distinct from new.rules or old.visibility is distinct from new.visibility then
      perform app_private.send_match_feed('match-feed:' || new.id, 'match', message);
    end if;
    if old.status is distinct from new.status and new.visibility::text = 'PUBLIC' then
      perform app_private.send_match_feed('live-matches', 'match', message);
    end if;
  exception when others then
    raise warning 'match feed match broadcast failed: %', sqlstate;
  end;
  return null;
end
$$;

revoke all on function app_private.send_match_feed(text, text, jsonb), app_private.feed_int(jsonb),
  app_private.broadcast_match_event(), app_private.broadcast_match_snapshot(), app_private.broadcast_match_change()
  from public, anon, authenticated;

-- Triggers only where Realtime's send function exists (hosted Supabase). Local
-- databases without the realtime schema keep scoring exactly as before.
do $$
begin
  if to_regprocedure('realtime.send(jsonb, text, text, boolean)') is not null then
    create trigger match_events_broadcast_feed after insert or delete on public.match_events
      for each row execute function app_private.broadcast_match_event();
    create trigger match_snapshots_broadcast_feed after insert or update on public.match_snapshots
      for each row execute function app_private.broadcast_match_snapshot();
    create trigger matches_broadcast_feed
      after insert or update of status, result, toss_winner_team_id, toss_choice, team_a_id, team_b_id, rules, visibility
      on public.matches
      for each row execute function app_private.broadcast_match_change();
  end if;
end;
$$;

-- Realtime Authorization (RLS on realtime.messages; RLS is already enabled
-- there, so it is not altered). Permissive: receive broadcasts on a feed
-- topic the viewer may read. Restrictive guards keep these topics exact even
-- if another permissive policy is ever added: no receiving beyond the match's
-- audience, and no client sends (insert) on any feed topic.
do $$
begin
  if to_regclass('realtime.messages') is not null and to_regprocedure('realtime.topic()') is not null then
    execute $p$
      create policy sportstage_match_feed_receive on realtime.messages
        for select to anon, authenticated
        using (realtime.messages.extension = 'broadcast'
          and app_private.is_match_feed_topic((select realtime.topic()))
          and app_private.can_receive_match_feed((select realtime.topic())))
    $p$;
    execute $p$
      create policy sportstage_match_feed_receive_guard on realtime.messages
        as restrictive for select to anon, authenticated
        using ((not app_private.is_match_feed_topic((select realtime.topic()))
            or app_private.can_receive_match_feed((select realtime.topic())))
          and (not app_private.is_match_feed_topic(realtime.messages.topic)
            or app_private.can_receive_match_feed(realtime.messages.topic)))
    $p$;
    execute $p$
      create policy sportstage_match_feed_no_client_send on realtime.messages
        as restrictive for insert to anon, authenticated
        with check (not app_private.is_match_feed_topic(realtime.messages.topic)
          and not app_private.is_match_feed_topic((select realtime.topic())))
    $p$;
  end if;
end;
$$;
