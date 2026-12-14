-- Live video (feature-flagged by EXPO_PUBLIC_ENABLE_LIVE_VIDEO). One row per
-- provider live input. Clients only read; the stream-* Edge Functions write
-- with the service role. Ingest keys are never stored here: provider_input_id
-- is enough for the server to fetch them from Cloudflare Stream on demand.

create table public.match_streams (
  id uuid primary key default gen_random_uuid(),
  match_id uuid not null references public.matches(id) on delete cascade,
  sport text not null default 'CRICKET' check (sport = 'CRICKET'),
  created_by uuid references public.profiles(id) on delete set null,
  provider text not null default 'CLOUDFLARE' check (provider = 'CLOUDFLARE'),
  provider_input_id text check (provider_input_id is null or provider_input_id ~ '^[A-Za-z0-9]{8,64}$'),
  status text not null default 'CREATED'
    check (status in ('CREATED', 'LIVE', 'RECONNECTING', 'ENDED', 'FAILED')),
  visibility text not null default 'TOURNAMENT'
    check (visibility in ('PUBLIC', 'TOURNAMENT', 'FOLLOWERS')),
  playback_url text check (playback_url is null or playback_url like 'https://%'),
  replay_url text check (replay_url is null or replay_url like 'https://%'),
  recording_id text check (recording_id is null or recording_id ~ '^[A-Za-z0-9]{8,64}$'),
  started_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Set by trigger; the stream-sweep job measures RECONNECTING time from it.
  status_changed_at timestamptz not null default now(),
  constraint match_streams_terminal_has_end check (status not in ('ENDED', 'FAILED') or ended_at is not null)
);

-- One active (not ENDED/FAILED) stream per match. stream-create relies on this
-- index to stay idempotent under concurrent requests.
create unique index match_streams_one_active_per_match
  on public.match_streams(match_id) where status not in ('ENDED', 'FAILED');
create unique index match_streams_provider_input_idx
  on public.match_streams(provider, provider_input_id) where provider_input_id is not null;
create index match_streams_match_created_idx on public.match_streams(match_id, created_at desc);
create index match_streams_active_sweep_idx
  on public.match_streams(status, status_changed_at) where status not in ('ENDED', 'FAILED');

create function app_private.touch_match_stream()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  if new.status is distinct from old.status then new.status_changed_at := now(); end if;
  return new;
end
$$;
revoke all on function app_private.touch_match_stream() from public, anon, authenticated;
create trigger match_streams_touch before update on public.match_streams
  for each row execute function app_private.touch_match_stream();

-- Who may stream: the match's scorer (an active tournament SCORER, or the
-- creator of a standalone match) or an organiser/co-organiser of its tournament.
-- Mirrors app_private.can_manage_match plus shared organiser access.
create function app_private.can_stream_cricket_match(p_match_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and exists (
    select 1 from public.matches m where m.id = p_match_id and (
      (m.tournament_id is null and m.created_by = auth.uid())
      or (m.tournament_id is not null and (
        app_private.can_manage_cricket_tournament(m.tournament_id)
        or exists (
          select 1 from public.tournament_members tm
          where tm.tournament_id = m.tournament_id and tm.account_id = auth.uid()
            and tm.role in ('OWNER', 'ADMIN', 'SCORER') and tm.status = 'ACTIVE'
        )
      ))
    )
  )
$$;

-- Edge Functions call this with the signed-in user's JWT.
create function public.can_stream_cricket_match(p_match_id uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select app_private.can_stream_cricket_match(p_match_id)
$$;

revoke all on function app_private.can_stream_cricket_match(uuid), public.can_stream_cricket_match(uuid)
  from public, anon;
grant execute on function app_private.can_stream_cricket_match(uuid), public.can_stream_cricket_match(uuid)
  to authenticated;

-- Who may watch. A stream never widens the match's own audience:
-- * PUBLIC: anyone who can see the match publicly - a PUBLIC match outside a
--   private tournament for signed-in users; signed-out guests additionally need
--   the tournament's guest_viewing switch (same rule as the guest workspace).
-- * TOURNAMENT: active tournament members, players on a team in the match or
--   tournament, and anyone who may stream it.
-- * FOLLOWERS: the TOURNAMENT audience plus followers of the match or tournament.
create function app_private.can_view_match_stream(p_match_id uuid, p_visibility text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.matches m
    left join public.tournaments t on t.id = m.tournament_id
    where m.id = p_match_id and (
      (p_visibility = 'PUBLIC' and m.visibility = 'PUBLIC' and (
        (auth.uid() is not null and (m.tournament_id is null or t.visibility = 'PUBLIC'))
        or (auth.uid() is null and m.tournament_id is not null and coalesce(t.guest_viewing, false))
      ))
      or (auth.uid() is not null and (
        app_private.can_stream_cricket_match(m.id)
        or exists (
          select 1 from public.tournament_members tm
          where tm.tournament_id = m.tournament_id and tm.account_id = auth.uid() and tm.status = 'ACTIVE'
        )
        or exists (
          select 1 from public.team_account_members member
          join public.teams team on team.id = member.team_id
          where member.account_id = auth.uid() and member.status = 'ACTIVE'
            and (team.id in (m.team_a_id, m.team_b_id)
              or (m.tournament_id is not null and team.tournament_id = m.tournament_id))
        )
        or (p_visibility in ('PUBLIC', 'FOLLOWERS') and (
          exists (
            select 1 from public.match_follows mf
            where mf.match_id = m.id and mf.account_id = auth.uid() and mf.status = 'ACTIVE'
          )
          or exists (
            select 1 from public.tournament_follows tf
            where tf.tournament_id = m.tournament_id and tf.account_id = auth.uid() and tf.status = 'ACTIVE'
          )
        ))
      ))
    )
  )
$$;

-- The read policy runs this as anon for signed-out guests. Policies bind the
-- function when created, so anon needs EXECUTE only, not USAGE on app_private.
revoke all on function app_private.can_view_match_stream(uuid, text) from public, anon, authenticated;
grant execute on function app_private.can_view_match_stream(uuid, text) to anon, authenticated;

alter table public.match_streams enable row level security;

-- Read only, and only client-safe columns. No insert/update/delete policies or
-- grants: only the service role (Edge Functions) writes.
revoke all on public.match_streams from public, anon, authenticated;
grant select (id, match_id, sport, status, visibility, playback_url, replay_url, started_at, ended_at, created_at)
  on public.match_streams to anon, authenticated;
grant select, insert, update, delete on public.match_streams to service_role;

create policy match_streams_read_audience on public.match_streams
  for select to anon, authenticated
  using (app_private.can_view_match_stream(match_id, visibility));

-- streamApi.subscribeToMatch listens for postgres_changes on this table.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'match_streams'
    ) then
    alter publication supabase_realtime add table public.match_streams;
  end if;
end;
$$;

-- Server-side expiry (stream-sweep Edge Function). Ends streams the phone
-- abandoned: RECONNECTING past the grace period, CREATED but never connected,
-- or past the maximum length. Called by pg_cron every minute; it only makes an
-- HTTP request when an active stream may be due, and only when both Vault
-- secrets exist (stream_sweep_url, stream_sweep_secret). See
-- docs/streaming/backend-setup.md. pg_net and Vault are resolved at run time.
create function app_private.request_stream_sweep()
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
  ) then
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

-- Schedule only where pg_cron and pg_net are installed (hosted Supabase once
-- enabled). Elsewhere the migration still applies; schedule it later with the
-- snippet in docs/streaming/backend-setup.md.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
    and exists (select 1 from pg_extension where extname = 'pg_net') then
    perform cron.schedule('sportstage-stream-sweep', '* * * * *', 'select app_private.request_stream_sweep()');
  end if;
end;
$$;
