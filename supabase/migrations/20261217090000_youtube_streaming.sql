-- YouTube live streaming, phase 1 (docs/streaming/youtube-streaming-requirements.md, Y1).
-- PUBLIC streams may be delivered by YouTube: the organiser's own connected
-- channel, else the SportStage fallback channel. Cloudflare rows are unchanged:
-- every new column is nullable or defaults to the Cloudflare behaviour.
-- Applied migrations are not edited; generated constraint names are looked up
-- in pg_constraint, not assumed.

-- ---------------------------------------------------------------------------
-- YouTube connections (one per account) and one-time OAuth states.
-- Server only: no client grants. The Edge Functions use the service-role RPCs
-- below; the refresh token is encrypted there (AES-GCM, secret
-- YOUTUBE_TOKEN_KEY), so the database never sees it in plain text.
-- ---------------------------------------------------------------------------

create table app_private.youtube_connections (
  id uuid primary key default gen_random_uuid(),
  -- Account deletion (auth.users -> profiles) deletes the connection.
  account_id uuid not null unique references public.profiles(id) on delete cascade,
  channel_id text not null check (channel_id ~ '^[A-Za-z0-9_-]{6,64}$'),
  channel_title text check (channel_title is null or char_length(channel_title) <= 200),
  refresh_token_ciphertext text not null check (char_length(refresh_token_ciphertext) between 16 and 4096
    and refresh_token_ciphertext ~ '^[A-Za-z0-9+/=_-]+$'),
  refresh_token_iv text not null check (refresh_token_iv ~ '^[A-Za-z0-9+/=_-]{8,64}$'),
  scopes text[] not null default '{}',
  -- Readiness check at connect/refresh (stream-create reads these).
  live_ready boolean not null default false,
  embed_ready boolean not null default false,
  -- YouTube blocked live streaming on this channel: never fall back for it.
  live_blocked boolean not null default false,
  status text not null default 'CONNECTED' check (status in ('CONNECTED', 'NEEDS_RECONNECT')),
  checked_at timestamptz,
  -- Readiness re-checks (youtube-connect refresh): at most one a minute, 20 a UTC day.
  checks_day date,
  checks_today integer not null default 0 check (checks_today >= 0),
  connected_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table app_private.youtube_connections enable row level security;
revoke all on app_private.youtube_connections from public, anon, authenticated;
grant select, insert, update, delete on app_private.youtube_connections to service_role;

create table app_private.youtube_oauth_states (
  -- SHA-256 (hex) of the random state; the state itself is never stored.
  state_hash text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
  account_id uuid not null references public.profiles(id) on delete cascade,
  -- PKCE verifier (RFC 7636: 43-128 unreserved characters). Useless without the one-time code.
  code_verifier text check (code_verifier is null or code_verifier ~ '^[A-Za-z0-9._~-]{43,128}$'),
  -- Where the callback sends the user back: the app deep link or the web account page.
  return_to text not null default 'native' check (return_to in ('native', 'web')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes',
  consumed_at timestamptz,
  check (expires_at <= created_at + interval '10 minutes')
);
create index youtube_oauth_states_account_idx on app_private.youtube_oauth_states(account_id, created_at desc);

alter table app_private.youtube_oauth_states enable row level security;
revoke all on app_private.youtube_oauth_states from public, anon, authenticated;
grant select, insert, update, delete on app_private.youtube_oauth_states to service_role;

-- A connection the OAuth callback received but the signed-in user has not
-- confirmed yet (login-CSRF guard): youtube-connect `complete` must present
-- the one-time nonce from the redirect with a session of the same account.
-- One per account; never used for streaming; expires after 10 minutes.
create table app_private.youtube_pending_connections (
  account_id uuid primary key references public.profiles(id) on delete cascade,
  nonce_hash text not null unique check (nonce_hash ~ '^[0-9a-f]{64}$'),
  channel_id text not null check (channel_id ~ '^[A-Za-z0-9_-]{6,64}$'),
  channel_title text check (channel_title is null or char_length(channel_title) <= 200),
  refresh_token_ciphertext text not null check (char_length(refresh_token_ciphertext) between 16 and 4096
    and refresh_token_ciphertext ~ '^[A-Za-z0-9+/=_-]+$'),
  refresh_token_iv text not null check (refresh_token_iv ~ '^[A-Za-z0-9+/=_-]{8,64}$'),
  scopes text[] not null default '{}',
  live_ready boolean not null default false,
  embed_ready boolean not null default false,
  live_blocked boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes',
  check (expires_at <= created_at + interval '10 minutes')
);
alter table app_private.youtube_pending_connections enable row level security;
revoke all on app_private.youtube_pending_connections from public, anon, authenticated;
grant select, insert, update, delete on app_private.youtube_pending_connections to service_role;

-- Channels YouTube has blocked from live streaming, and the account that had
-- them. Survives disconnect, so a blocked organiser cannot reach the
-- SportStage fallback channel by disconnecting (circumvention). Cleared only
-- when a later readiness check on that channel shows it can stream again.
create table app_private.youtube_blocked_channels (
  channel_id text primary key check (channel_id ~ '^[A-Za-z0-9_-]{6,64}$'),
  account_id uuid references public.profiles(id) on delete set null,
  blocked_at timestamptz not null default now()
);
create index youtube_blocked_channels_account_idx on app_private.youtube_blocked_channels(account_id) where account_id is not null;
alter table app_private.youtube_blocked_channels enable row level security;
revoke all on app_private.youtube_blocked_channels from public, anon, authenticated;
grant select, insert, update, delete on app_private.youtube_blocked_channels to service_role;

create function app_private.track_youtube_block()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.live_blocked then
    insert into app_private.youtube_blocked_channels as b(channel_id, account_id)
    values (new.channel_id, new.account_id)
    on conflict (channel_id) do update set account_id = excluded.account_id, blocked_at = now();
  elsif new.live_ready and (tg_op = 'INSERT' or new.checked_at is distinct from old.checked_at
      or new.channel_id is distinct from old.channel_id) then
    -- A successful check: the channel can stream live again.
    delete from app_private.youtube_blocked_channels b where b.channel_id = new.channel_id;
  end if;
  return null;
end
$$;
revoke all on function app_private.track_youtube_block() from public, anon, authenticated;
create trigger youtube_connections_track_block after insert or update on app_private.youtube_connections
  for each row execute function app_private.track_youtube_block();

-- ---------------------------------------------------------------------------
-- match_streams: provider and YouTube fields
-- ---------------------------------------------------------------------------

-- Replace the CLOUDFLARE-only check on match_streams.provider, whatever it is named.
do $$
declare
  found_names text[];
begin
  select array_agg(c.conname order by c.conname) into found_names
  from pg_constraint c
  where c.conrelid = 'public.match_streams'::regclass and c.contype = 'c'
    and c.conkey = array[(select a.attnum from pg_attribute a
      where a.attrelid = 'public.match_streams'::regclass and a.attname = 'provider')]::smallint[];
  if coalesce(array_length(found_names, 1), 0) <> 1 then
    raise exception 'Expected one check constraint on match_streams.provider, found %', coalesce(found_names::text, 'none');
  end if;
  execute format('alter table public.match_streams drop constraint %I', found_names[1]);
end;
$$;

alter table public.match_streams
  -- Client-readable (contract MatchStream.youtube / burnedInScore).
  add column youtube_video_id text check (youtube_video_id is null or youtube_video_id ~ '^[A-Za-z0-9_-]{6,64}$'),
  add column youtube_channel_kind text check (youtube_channel_kind in ('ORGANISER', 'SPORTSTAGE')),
  add column youtube_channel_title text check (youtube_channel_title is null or char_length(youtube_channel_title) <= 200),
  add column youtube_embeddable boolean,
  add column youtube_latency text check (youtube_latency in ('normal', 'low', 'ultraLow')),
  add column burned_in_score boolean not null default false,
  -- Server only: the YouTube liveStream (its key is fetched on demand, never stored),
  -- the organiser connection that owns the broadcast, and the made-for-kids
  -- declaration (needed to re-provision a row whose first attempt was interrupted).
  add column youtube_stream_id text check (youtube_stream_id is null or youtube_stream_id ~ '^[A-Za-z0-9_-]{6,128}$'),
  add column youtube_connection_id uuid references app_private.youtube_connections(id) on delete set null,
  add column youtube_made_for_kids boolean;

alter table public.match_streams
  add constraint match_streams_provider_allowed check (provider in ('CLOUDFLARE', 'YOUTUBE')),
  -- YouTube videos are public on YouTube: only PUBLIC audiences may use it.
  add constraint match_streams_youtube_public_only check (provider <> 'YOUTUBE' or visibility = 'PUBLIC'),
  add constraint match_streams_youtube_fields check (case provider
    when 'YOUTUBE' then youtube_channel_kind is not null and youtube_latency is not null
      and youtube_made_for_kids is not null and provider_input_id is null
    else youtube_video_id is null and youtube_stream_id is null and youtube_channel_kind is null
      and youtube_connection_id is null and youtube_embeddable is null and youtube_latency is null
      and youtube_made_for_kids is null
  end),
  add constraint match_streams_youtube_organiser_connection check (
    youtube_connection_id is null or youtube_channel_kind = 'ORGANISER');

create unique index match_streams_youtube_video_idx on public.match_streams(youtube_video_id)
  where youtube_video_id is not null;
-- stream-create counts active fallback streams (cap 8; YouTube allows 10 per channel).
create index match_streams_youtube_active_idx on public.match_streams(youtube_channel_kind, youtube_connection_id)
  where provider = 'YOUTUBE' and status in ('CREATED', 'LIVE', 'RECONNECTING');

-- The client columns streamApi selects (MATCH_STREAM_COLUMNS). Never
-- youtube_stream_id, youtube_connection_id or youtube_made_for_kids.
grant select (provider, youtube_video_id, youtube_channel_kind, youtube_channel_title, youtube_embeddable, youtube_latency, burned_in_score)
  on public.match_streams to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Service-role RPCs for youtube-connect, youtube-oauth-callback and stream-*.
-- app_private is not exposed over the Data API, so these are the only way in.
-- ---------------------------------------------------------------------------

create function public.youtube_create_oauth_state(p_account_id uuid, p_state_hash text, p_code_verifier text, p_return_to text)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  expires timestamptz;
begin
  -- Housekeeping: expired or used states, and all but this account's newest few.
  delete from app_private.youtube_oauth_states s where s.expires_at < now() or s.consumed_at is not null;
  delete from app_private.youtube_oauth_states s where s.account_id = p_account_id and s.state_hash in (
    select o.state_hash from app_private.youtube_oauth_states o where o.account_id = p_account_id
    order by o.created_at desc offset 4);
  insert into app_private.youtube_oauth_states(state_hash, account_id, code_verifier, return_to)
  values (p_state_hash, p_account_id, p_code_verifier, coalesce(p_return_to, 'native'))
  returning expires_at into expires;
  return expires;
end
$$;

-- One-time: marks the state consumed and returns it, or nothing when unknown,
-- expired or already used (replay).
create function public.youtube_consume_oauth_state(p_state_hash text)
returns table (account_id uuid, code_verifier text, return_to text)
language sql security definer set search_path = '' as $$
  update app_private.youtube_oauth_states s set consumed_at = now()
  where s.state_hash = p_state_hash and s.consumed_at is null and s.expires_at > now()
  returning s.account_id, s.code_verifier, s.return_to
$$;

-- By account or by id (stream functions resolve a row's connection by id).
create function public.youtube_get_connection(p_account_id uuid default null, p_connection_id uuid default null)
returns table (
  id uuid, account_id uuid, channel_id text, channel_title text, refresh_token_ciphertext text, refresh_token_iv text,
  scopes text[], live_ready boolean, embed_ready boolean, live_blocked boolean, status text,
  checked_at timestamptz, connected_at timestamptz, updated_at timestamptz
)
language sql stable security definer set search_path = '' as $$
  select c.id, c.account_id, c.channel_id, c.channel_title, c.refresh_token_ciphertext, c.refresh_token_iv,
    c.scopes, c.live_ready, c.embed_ready, c.live_blocked, c.status, c.checked_at, c.connected_at, c.updated_at
  from app_private.youtube_connections c
  where (p_account_id is not null or p_connection_id is not null)
    and (p_account_id is null or c.account_id = p_account_id)
    and (p_connection_id is null or c.id = p_connection_id)
$$;

-- Connect or reconnect (one row per account; a new channel replaces the old one).
create function public.youtube_save_connection(
  p_account_id uuid, p_channel_id text, p_channel_title text, p_ciphertext text, p_iv text, p_scopes text[],
  p_live_ready boolean, p_embed_ready boolean, p_live_blocked boolean
)
returns uuid language sql security definer set search_path = '' as $$
  insert into app_private.youtube_connections as c(account_id, channel_id, channel_title, refresh_token_ciphertext,
    refresh_token_iv, scopes, live_ready, embed_ready, live_blocked, status, checked_at, connected_at, updated_at)
  values (p_account_id, p_channel_id, p_channel_title, p_ciphertext, p_iv, coalesce(p_scopes, '{}'),
    p_live_ready, p_embed_ready, p_live_blocked, 'CONNECTED', now(), now(), now())
  on conflict (account_id) do update set
    channel_id = excluded.channel_id, channel_title = excluded.channel_title,
    refresh_token_ciphertext = excluded.refresh_token_ciphertext, refresh_token_iv = excluded.refresh_token_iv,
    scopes = excluded.scopes, live_ready = excluded.live_ready, embed_ready = excluded.embed_ready,
    live_blocked = excluded.live_blocked, status = 'CONNECTED', checked_at = now(), connected_at = now(), updated_at = now()
  returning c.id
$$;

-- Readiness re-check results, or NEEDS_RECONNECT when Google refused the token.
-- Null arguments keep the current value.
create function public.youtube_update_connection(
  p_connection_id uuid, p_live_ready boolean default null, p_embed_ready boolean default null,
  p_live_blocked boolean default null, p_status text default null
)
returns void language sql security definer set search_path = '' as $$
  update app_private.youtube_connections c set
    live_ready = coalesce(p_live_ready, c.live_ready),
    embed_ready = coalesce(p_embed_ready, c.embed_ready),
    live_blocked = coalesce(p_live_blocked, c.live_blocked),
    status = coalesce(p_status, c.status),
    checked_at = case when p_live_ready is not null or p_embed_ready is not null or p_live_blocked is not null
      then now() else c.checked_at end,
    updated_at = now()
  where c.id = p_connection_id
$$;

-- Disconnect: the token is revoked at Google first by youtube-connect.
create function public.youtube_delete_connection(p_account_id uuid)
returns boolean language sql security definer set search_path = '' as $$
  with deleted as (delete from app_private.youtube_connections c where c.account_id = p_account_id returning c.id)
  select exists (select 1 from deleted)
$$;

revoke all on function
  public.youtube_create_oauth_state(uuid, text, text, text),
  public.youtube_consume_oauth_state(text),
  public.youtube_get_connection(uuid, uuid),
  public.youtube_save_connection(uuid, text, text, text, text, text[], boolean, boolean, boolean),
  public.youtube_update_connection(uuid, boolean, boolean, boolean, text),
  public.youtube_delete_connection(uuid)
  from public, anon, authenticated;
grant execute on function
  public.youtube_create_oauth_state(uuid, text, text, text),
  public.youtube_consume_oauth_state(text),
  public.youtube_get_connection(uuid, uuid),
  public.youtube_save_connection(uuid, text, text, text, text, text[], boolean, boolean, boolean),
  public.youtube_update_connection(uuid, boolean, boolean, boolean, text),
  public.youtube_delete_connection(uuid)
  to service_role;

-- The signed-in user's own connection in the contract YouTubeConnection shape,
-- or null when not connected. Never tokens, scopes or other accounts' rows.
-- serviceAvailable/fallbackAvailable depend on Edge Function secrets the
-- database cannot see: only youtube-connect returns them.
create function public.get_my_youtube_connection()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object(
      'status', c.status,
      'channelId', c.channel_id,
      'channelTitle', c.channel_title,
      'liveReady', c.live_ready,
      'embedReady', c.embed_ready,
      'liveBlocked', c.live_blocked,
      'connectedAt', to_char(c.connected_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
  from app_private.youtube_connections c
  where auth.uid() is not null and c.account_id = auth.uid()
$$;
revoke all on function public.get_my_youtube_connection() from public, anon, authenticated;
grant execute on function public.get_my_youtube_connection() to authenticated;

-- ---------------------------------------------------------------------------
-- Login-CSRF guard, block record, refresh throttle (service-role RPCs)
-- ---------------------------------------------------------------------------

-- Callback: park the connection until the signed-in user completes it.
create function public.youtube_save_pending_connection(
  p_account_id uuid, p_nonce_hash text, p_channel_id text, p_channel_title text, p_ciphertext text, p_iv text,
  p_scopes text[], p_live_ready boolean, p_embed_ready boolean, p_live_blocked boolean
)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  expires timestamptz;
begin
  delete from app_private.youtube_pending_connections p where p.expires_at < now();
  insert into app_private.youtube_pending_connections as p(account_id, nonce_hash, channel_id, channel_title,
    refresh_token_ciphertext, refresh_token_iv, scopes, live_ready, embed_ready, live_blocked)
  values (p_account_id, p_nonce_hash, p_channel_id, p_channel_title, p_ciphertext, p_iv, coalesce(p_scopes, '{}'),
    p_live_ready, p_embed_ready, p_live_blocked)
  on conflict (account_id) do update set nonce_hash = excluded.nonce_hash, channel_id = excluded.channel_id,
    channel_title = excluded.channel_title, refresh_token_ciphertext = excluded.refresh_token_ciphertext,
    refresh_token_iv = excluded.refresh_token_iv, scopes = excluded.scopes, live_ready = excluded.live_ready,
    embed_ready = excluded.embed_ready, live_blocked = excluded.live_blocked, created_at = now(),
    expires_at = now() + interval '10 minutes'
  returning p.expires_at into expires;
  return expires;
end
$$;

-- complete: removes and returns the pending row for a nonce, once (expired
-- rows too, flagged, so the caller can revoke their token). The caller checks
-- the account and activates it with youtube_save_connection.
create function public.youtube_take_pending_connection(p_nonce_hash text)
returns table (
  account_id uuid, channel_id text, channel_title text, refresh_token_ciphertext text, refresh_token_iv text,
  scopes text[], live_ready boolean, embed_ready boolean, live_blocked boolean, expired boolean
)
language sql security definer set search_path = '' as $$
  delete from app_private.youtube_pending_connections p where p.nonce_hash = p_nonce_hash
  returning p.account_id, p.channel_id, p.channel_title, p.refresh_token_ciphertext, p.refresh_token_iv,
    p.scopes, p.live_ready, p.embed_ready, p.live_blocked, p.expires_at <= now()
$$;

-- Fallback refused: the account, or its connected channel, is recorded as blocked.
create function public.youtube_is_blocked(p_account_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from app_private.youtube_blocked_channels b
    where b.account_id = p_account_id
      or b.channel_id in (select c.channel_id from app_private.youtube_connections c where c.account_id = p_account_id)
  )
$$;

-- refresh throttle: 'ok' (claimed), 'too_soon' (< 60 s since the last check) or 'daily_limit' (20 per UTC day).
create function public.youtube_claim_readiness_check(p_connection_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  current_row app_private.youtube_connections%rowtype;
  today date := (now() at time zone 'UTC')::date;
begin
  select * into current_row from app_private.youtube_connections c where c.id = p_connection_id for update;
  if not found then return 'missing'; end if;
  if current_row.checked_at is not null and current_row.checked_at > now() - interval '60 seconds' then return 'too_soon'; end if;
  if current_row.checks_day = today and current_row.checks_today >= 20 then return 'daily_limit'; end if;
  update app_private.youtube_connections c set
    checks_today = case when c.checks_day = today then c.checks_today + 1 else 1 end,
    checks_day = today, checked_at = now()
  where c.id = p_connection_id;
  return 'ok';
end
$$;

revoke all on function
  public.youtube_save_pending_connection(uuid, text, text, text, text, text, text[], boolean, boolean, boolean),
  public.youtube_take_pending_connection(text),
  public.youtube_is_blocked(uuid),
  public.youtube_claim_readiness_check(uuid)
  from public, anon, authenticated;
grant execute on function
  public.youtube_save_pending_connection(uuid, text, text, text, text, text, text[], boolean, boolean, boolean),
  public.youtube_take_pending_connection(text),
  public.youtube_is_blocked(uuid),
  public.youtube_claim_readiness_check(uuid)
  to service_role;

-- ---------------------------------------------------------------------------
-- SportStage fallback cap, enforced atomically: at most 8 active streams on
-- the SportStage channel (YouTube allows 10). Concurrent writers serialise on
-- an advisory lock held until commit; over the cap raises SQLSTATE YTCAP.
-- ---------------------------------------------------------------------------

create function app_private.enforce_youtube_fallback_cap()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.provider = 'YOUTUBE' and new.youtube_channel_kind = 'SPORTSTAGE'
    and new.status in ('CREATED', 'LIVE', 'RECONNECTING')
    and (tg_op = 'INSERT' or old.youtube_channel_kind is distinct from 'SPORTSTAGE'
      or old.status not in ('CREATED', 'LIVE', 'RECONNECTING')) then
    perform pg_advisory_xact_lock(hashtext('sportstage_youtube_fallback'));
    if (select count(*) from public.match_streams s
        where s.provider = 'YOUTUBE' and s.youtube_channel_kind = 'SPORTSTAGE'
          and s.status in ('CREATED', 'LIVE', 'RECONNECTING') and s.id <> new.id) >= 8 then
      raise exception 'SportStage YouTube channel is full' using errcode = 'YTCAP';
    end if;
  end if;
  return new;
end
$$;
revoke all on function app_private.enforce_youtube_fallback_cap() from public, anon, authenticated;
create trigger match_streams_youtube_fallback_cap before insert or update of provider, youtube_channel_kind, status
  on public.match_streams for each row execute function app_private.enforce_youtube_fallback_cap();

-- ---------------------------------------------------------------------------
-- Sweep wake-up: YouTube has no webhook, so while a YouTube stream is active
-- the sweep runs every minute to read broadcast status (batched per channel).
-- Otherwise identical to the stage 1 version.
-- ---------------------------------------------------------------------------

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
      or (s.provider = 'YOUTUBE' and s.status in ('CREATED', 'LIVE', 'RECONNECTING'))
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
