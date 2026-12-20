-- Quick match: an organiser types two teams (player names and mobile numbers)
-- and starts scoring at once. Nobody needs an account. After the match starts,
-- the quick-match-accounts Edge Function links every number to its SportStage
-- account, or creates one that the player can open later with a phone OTP.
--
-- Phone numbers are private: they live in app_private only, and no client call
-- reveals whether a number already has an account.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table app_private.quick_match_teams (
  team_id uuid primary key references public.teams(id) on delete cascade,
  organiser_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table app_private.quick_match_contacts (
  id uuid primary key default gen_random_uuid(),
  organiser_id uuid not null references public.profiles(id) on delete cascade,
  player_id uuid not null unique references public.players(id) on delete cascade,
  -- SMS/voice sign-in supports Indian mobile numbers only.
  phone text not null check (phone ~ '^\+91[6-9][0-9]{9}$'),
  -- The name the organiser typed last.
  display_name text not null check (char_length(display_name) between 1 and 60),
  -- DRAFT: match not started. WAITING: several accounts list this number and
  -- none has verified it; linked as soon as one does.
  status text not null default 'DRAFT'
    check (status in ('DRAFT', 'PENDING', 'PROCESSING', 'LINKED', 'WAITING', 'FAILED')),
  -- VERIFIED/CREATED: the account owns the number. CONTACT: the account lists
  -- it as contact phone; an account that later verifies the number takes over.
  link_basis text check (link_basis in ('VERIFIED', 'CONTACT', 'CREATED')),
  -- Deleting the account also deletes the stored number.
  account_id uuid references public.profiles(id) on delete cascade,
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organiser_id, phone),
  check (status <> 'LINKED' or (account_id is not null and link_basis is not null))
);
create index quick_match_contacts_queue_idx on app_private.quick_match_contacts(next_attempt_at)
  where status in ('PENDING', 'PROCESSING');
create index quick_match_contacts_phone_idx on app_private.quick_match_contacts(phone);
create index quick_match_contacts_account_idx on app_private.quick_match_contacts(account_id) where account_id is not null;

alter table app_private.quick_match_teams enable row level security;
alter table app_private.quick_match_contacts enable row level security;
revoke all on app_private.quick_match_teams, app_private.quick_match_contacts from public, anon, authenticated;

-- Other names organisers used for an account. Visible to that account only.
create table public.account_aliases (
  account_id uuid not null references public.profiles(id) on delete cascade,
  alias text not null check (char_length(alias) between 1 and 60),
  normalized_alias text not null,
  created_at timestamptz not null default now(),
  primary key (account_id, normalized_alias)
);
alter table public.account_aliases enable row level security;
revoke all on public.account_aliases from public, anon, authenticated;
grant select on public.account_aliases to authenticated;
create policy account_aliases_read_own on public.account_aliases for select to authenticated
  using (account_id = (select auth.uid()));

alter table public.player_account_links drop constraint if exists player_account_links_link_method_check;
alter table public.player_account_links add constraint player_account_links_link_method_check
  check (link_method in ('EXISTING', 'EMAIL', 'PHONE', 'EMAIL_PHONE', 'MANUAL', 'NEW_ACCOUNT', 'QUICK_MATCH'));

create function app_private.normalize_person_name(p_name text)
returns text language sql immutable set search_path = '' as $$
  select lower(regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g'))
$$;
revoke all on function app_private.normalize_person_name(text) from public, anon, authenticated;

create function app_private.save_account_alias(p_account_id uuid, p_name text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.account_aliases(account_id, alias, normalized_alias)
  select profile.id, trim(p_name), app_private.normalize_person_name(p_name)
  from public.profiles profile
  where profile.id = p_account_id
    and app_private.normalize_person_name(p_name) not in ('', app_private.normalize_person_name(profile.display_name))
  on conflict do nothing;
end $$;
revoke all on function app_private.save_account_alias(uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Organiser: create or replace one quick team. The client chooses the team ID,
-- so a retry or an edit before the match starts updates the same team.
-- Returns the player IDs in the order they were typed.
-- ---------------------------------------------------------------------------

create function app_private.save_quick_match_team(
  p_team_id uuid, p_name text, p_short_name text, p_color_hex text, p_players jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := (select auth.uid());
  team_name text := trim(coalesce(p_name, ''));
  team_short text := upper(trim(coalesce(p_short_name, '')));
  item record;
  player_name text;
  phone_value text;
  contact app_private.quick_match_contacts%rowtype;
  player_value uuid;
  player_ids uuid[] := '{}';
  removed uuid[];
  team_created timestamptz;
  recent_contacts integer;
begin
  if actor is null then raise exception 'Sign in to start a quick match'; end if;
  if p_team_id is null then raise exception 'A team ID is required'; end if;
  if char_length(team_name) not between 2 and 60 then raise exception 'Enter a team name between 2 and 60 characters'; end if;
  if char_length(team_short) not between 1 and 4 then raise exception 'Enter a short team name of up to 4 characters'; end if;
  if p_color_hex is null or p_color_hex !~ '^#[0-9A-Fa-f]{6}$' then raise exception 'Choose a valid team colour'; end if;
  if jsonb_typeof(p_players) is distinct from 'array' then
    raise exception 'Add at least one player to each team';
  end if;
  if jsonb_array_length(p_players) = 0 then
    raise exception 'Add at least one player to each team';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('quick_match:' || actor::text, 0));

  if exists (select 1 from public.teams where id = p_team_id) then
    if not exists (
      select 1 from app_private.quick_match_teams quick
      join public.teams team on team.id = quick.team_id
      where quick.team_id = p_team_id and quick.organiser_id = actor and team.entity_owner_id = actor
    ) then raise exception 'You cannot change this team'; end if;
    if exists (
      select 1 from public.matches match
      where p_team_id in (match.team_a_id, match.team_b_id) and match.status not in ('SCHEDULED', 'SETUP')
    ) then raise exception 'This team has already started a match'; end if;
    update public.teams set name = team_name, short_name = team_short, color_hex = p_color_hex, updated_at = now()
    where id = p_team_id;
  else
    insert into public.teams(id, tournament_id, entity_owner_id, name, short_name, color_hex)
    values (p_team_id, null, actor, team_name, team_short, p_color_hex);
    insert into app_private.quick_match_teams(team_id, organiser_id) values (p_team_id, actor);
  end if;
  select created_at into team_created from app_private.quick_match_teams where team_id = p_team_id;

  for item in select value from jsonb_array_elements(p_players) with ordinality as entry(value, position) order by position loop
    player_name := regexp_replace(trim(coalesce(item.value->>'name', '')), '\s+', ' ', 'g');
    phone_value := nullif(trim(coalesce(item.value->>'phone', '')), '');
    if char_length(player_name) not between 1 and 60 then raise exception 'Enter a name of up to 60 characters for every player'; end if;
    if phone_value is not null and phone_value !~ '^\+91[6-9][0-9]{9}$' then
      raise exception 'Enter a valid Indian mobile number for %', player_name;
    end if;

    player_value := null;
    if phone_value is not null then
      select * into contact from app_private.quick_match_contacts where organiser_id = actor and phone = phone_value;
      if found then
        player_value := contact.player_id;
        update app_private.quick_match_contacts set display_name = player_name, updated_at = now() where id = contact.id;
        -- A player's own profile keeps the name they chose; the typed one becomes an alias.
        update public.players set display_name = player_name, updated_at = now()
        where id = player_value and profile_id is null and display_name <> player_name;
        if contact.account_id is not null then perform app_private.save_account_alias(contact.account_id, player_name); end if;
      end if;
    else
      -- Keep the same record when a team is saved again.
      select player.id into player_value
      from public.team_players roster join public.players player on player.id = roster.player_id
      where roster.team_id = p_team_id
        and app_private.normalize_person_name(player.display_name) = app_private.normalize_person_name(player_name)
        and player.id <> all(player_ids)
        and not exists (select 1 from app_private.quick_match_contacts other where other.player_id = player.id)
      limit 1;
    end if;

    if player_value is null then
      insert into public.players(display_name, role, created_by) values (player_name, 'AR', actor) returning id into player_value;
      if phone_value is not null then
        if recent_contacts is null then
          select count(*) into recent_contacts from app_private.quick_match_contacts
          where organiser_id = actor and created_at > now() - interval '1 day';
        end if;
        if recent_contacts >= 200 then
          raise exception 'You have added too many new players today. Try again tomorrow.';
        end if;
        insert into app_private.quick_match_contacts(organiser_id, player_id, phone, display_name)
        values (actor, player_value, phone_value, player_name);
        recent_contacts := recent_contacts + 1;
      end if;
    end if;
    if player_value = any(player_ids) then raise exception 'Each player needs a different mobile number'; end if;
    player_ids := player_ids || player_value;
    insert into public.team_players(team_id, player_id) values (p_team_id, player_value) on conflict do nothing;
  end loop;

  select coalesce(array_agg(player_id), '{}') into removed
  from public.team_players where team_id = p_team_id and player_id <> all(player_ids);
  delete from public.team_players where team_id = p_team_id and player_id = any(removed);
  -- Forget typed-by-mistake players (and their numbers) that were never used.
  delete from public.players player
  where player.id = any(removed) and player.created_by = actor and player.profile_id is null
    and player.source_system is null and player.created_at >= team_created
    and not exists (select 1 from public.team_players roster where roster.player_id = player.id)
    and not exists (select 1 from public.match_xis xi where xi.player_id = player.id)
    and not exists (select 1 from public.player_account_links link where link.player_id = player.id)
    and not exists (select 1 from app_private.quick_match_contacts used where used.player_id = player.id and used.status <> 'DRAFT');

  return jsonb_build_object('team_id', p_team_id, 'player_ids', to_jsonb(player_ids));
end $$;

create function public.save_quick_match_team(
  p_team_id uuid, p_name text, p_short_name text, p_color_hex text, p_players jsonb
) returns jsonb language sql security invoker set search_path = '' as $$
  select app_private.save_quick_match_team(p_team_id, p_name, p_short_name, p_color_hex, p_players)
$$;
revoke all on function app_private.save_quick_match_team(uuid, text, text, text, jsonb),
  public.save_quick_match_team(uuid, text, text, text, jsonb) from public, anon;
grant execute on function app_private.save_quick_match_team(uuid, text, text, text, jsonb),
  public.save_quick_match_team(uuid, text, text, text, jsonb) to authenticated;

-- Save both typed sides in one transaction and return each roster in batting order.
create function public.save_quick_match_teams(p_teams jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  team jsonb;
  team_id uuid;
  saved_team jsonb;
  saved_teams jsonb := '{}'::jsonb;
  player_ids text[];
  saved_players text[] := '{}';
begin
  if jsonb_typeof(p_teams) is distinct from 'array' then
    raise exception 'Enter one or two quick match teams';
  end if;
  if jsonb_array_length(p_teams) not between 1 and 2 then
    raise exception 'Enter one or two quick match teams';
  end if;

  for team in select value from jsonb_array_elements(p_teams) loop
    team_id := (team->>'team_id')::uuid;
    if saved_teams ? team_id::text then raise exception 'Choose two different teams'; end if;

    saved_team := app_private.save_quick_match_team(
      team_id, team->>'name', team->>'short_name', team->>'color_hex', team->'players'
    );
    player_ids := array(select jsonb_array_elements_text(saved_team->'player_ids'));
    if saved_players && player_ids then
      raise exception 'Each player needs a different mobile number';
    end if;

    saved_players := saved_players || player_ids;
    saved_teams := saved_teams || jsonb_build_object(team_id::text, saved_team->'player_ids');
  end loop;

  return saved_teams;
end $$;
revoke all on function public.save_quick_match_teams(jsonb) from public, anon;
grant execute on function public.save_quick_match_teams(jsonb) to authenticated;

-- Quick matches take their lineup sizes from the players selected for each side.
create or replace function app_private.validate_completed_playing_xi()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  match_id_value uuid := coalesce(new.match_id, old.match_id);
  team_id_value uuid := coalesce(new.team_id, old.team_id);
  current_match public.matches%rowtype;
  expected_players integer;
  actual_players integer;
  captains integer;
begin
  select * into current_match from public.matches where id = match_id_value and status = 'IN_PROGRESS';
  if not found then return null; end if;

  select count(*), count(*) filter (where is_captain) into actual_players, captains
  from public.match_xis where match_id = match_id_value and team_id = team_id_value;

  if current_match.tournament_id is null and jsonb_typeof(current_match.rules->'quickMatch') = 'object' then
    expected_players := case team_id_value
      when current_match.team_a_id then (current_match.rules->'quickMatch'->>'teamAPlayers')::integer
      when current_match.team_b_id then (current_match.rules->'quickMatch'->>'teamBPlayers')::integer
    end;
    if actual_players < 2 then raise exception 'Quick Match requires at least two players per team'; end if;
    if actual_players is distinct from expected_players then
      raise exception 'The Quick Match lineup changed. Confirm the players again';
    end if;
  else
    expected_players := greatest(1, coalesce((current_match.rules->>'playersPerSide')::integer, 11));
    if actual_players <> expected_players then
      raise exception 'Each Playing XI must contain exactly % players', expected_players;
    end if;
  end if;
  if captains <> 1 then raise exception 'Each Playing XI must contain exactly one match captain'; end if;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- Linking
-- ---------------------------------------------------------------------------

-- Give linked players the same participant access as other team members.
create function app_private.add_quick_match_memberships(p_player_id uuid, p_account_id uuid)
returns void language sql security definer set search_path = '' as $$
  insert into public.team_account_members(team_id, account_id, player_id, role, status)
  select distinct xi.team_id, p_account_id, p_player_id, 'PLAYER', 'ACTIVE'
  from public.match_xis xi where xi.player_id = p_player_id
  on conflict (team_id, account_id) do update set status = 'ACTIVE', player_id = excluded.player_id, updated_at = now()
  where public.team_account_members.status <> 'ACTIVE'
$$;
revoke all on function app_private.add_quick_match_memberships(uuid, uuid) from public, anon, authenticated;

create function app_private.link_quick_match_contact(p_contact_id uuid, p_account_id uuid, p_basis text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  contact app_private.quick_match_contacts%rowtype;
  account_user record;
  previous_account uuid;
  cricket_id uuid;
begin
  select * into strict contact from app_private.quick_match_contacts where id = p_contact_id for update;
  select id, raw_user_meta_data, raw_app_meta_data into strict account_user from auth.users where id = p_account_id;

  -- The verified owner of the number replaces an account that only listed it.
  select account_id into previous_account from public.player_account_links where player_id = contact.player_id;
  if previous_account is not null and previous_account <> p_account_id then
    delete from public.player_account_links where player_id = contact.player_id;
    delete from public.team_account_members where account_id = previous_account and player_id = contact.player_id;
    update public.players set profile_id = null, created_by = contact.organiser_id, updated_at = now()
    where id = contact.player_id and profile_id = previous_account;
  end if;

  if not exists (select 1 from public.profiles where id = p_account_id) then
    if account_user.raw_app_meta_data->>'created_via' = 'quick_match' then
      -- Created for this player: ready to use straight after the first phone sign-in.
      select id into cricket_id from public.sports where code = 'CRICKET';
      insert into public.profiles(id, display_name, primary_sport_id, onboarding_status, onboarding_completed_at)
      values (p_account_id, contact.display_name, cricket_id, 'COMPLETED', now());
      insert into public.account_sports(account_id, sport_id, access_status, is_primary)
      values (p_account_id, cricket_id, 'ACTIVE', true);
      insert into public.account_details(account_id, contact_phone, completed_at) values (p_account_id, contact.phone, now());
    else
      -- Signed up but has not finished their own profile yet.
      insert into public.profiles(id, display_name)
      values (p_account_id, coalesce(nullif(trim(account_user.raw_user_meta_data->>'display_name'), ''), contact.display_name));
    end if;
  end if;

  -- Statistics use linked players once an account has any link, so the
  -- account's existing player must be linked first.
  insert into public.player_account_links(account_id, player_id, is_primary, link_method)
  select p_account_id, player.id,
    not exists (select 1 from public.player_account_links link where link.account_id = p_account_id and link.is_primary), 'EXISTING'
  from public.players player where player.profile_id = p_account_id
  on conflict do nothing;
  perform app_private.attach_player_account(p_account_id, contact.player_id, 'QUICK_MATCH');
  -- A player's own profile is theirs to edit, not the organiser's.
  update public.players set created_by = p_account_id where id = contact.player_id and profile_id = p_account_id;

  perform app_private.save_account_alias(p_account_id, contact.display_name);
  perform app_private.add_quick_match_memberships(contact.player_id, p_account_id);

  update app_private.quick_match_contacts set status = 'LINKED', account_id = p_account_id, link_basis = p_basis,
    locked_at = null, last_error = null, attempts = 0, updated_at = now()
  where id = p_contact_id;
end $$;
revoke all on function app_private.link_quick_match_contact(uuid, uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Worker RPCs (service role only)
-- ---------------------------------------------------------------------------

create function public.claim_quick_match_contacts(p_limit integer default 25)
returns table (contact_id uuid, phone text, display_name text)
language sql security definer set search_path = '' as $$
  with due as (
    select contact.id from app_private.quick_match_contacts contact
    where (contact.status = 'PENDING' and contact.next_attempt_at <= now())
      or (contact.status = 'PROCESSING' and contact.locked_at < now() - interval '5 minutes')
    order by contact.next_attempt_at
    limit least(greatest(p_limit, 1), 100)
    for update skip locked
  )
  update app_private.quick_match_contacts contact
  set status = 'PROCESSING', locked_at = now(), attempts = contact.attempts + 1, updated_at = now()
  from due where contact.id = due.id
  returning contact.id, contact.phone, contact.display_name
$$;

-- Links the contact when its account is known. Returns LINKED, WAITING, or
-- CREATE when no account has this number and the worker must create one.
create function public.resolve_quick_match_contact(p_contact_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  contact app_private.quick_match_contacts%rowtype;
  account uuid;
  created boolean;
  candidates uuid[];
begin
  select * into contact from app_private.quick_match_contacts where id = p_contact_id for update;
  if not found or contact.status <> 'PROCESSING' then return 'SKIPPED'; end if;

  select u.id, coalesce(u.raw_app_meta_data->>'created_via' = 'quick_match', false) into account, created
  from auth.users u
  where u.phone_confirmed_at is not null and nullif(u.phone, '') is not null
    and ltrim(u.phone, '+') = ltrim(contact.phone, '+');
  if account is not null then
    perform app_private.link_quick_match_contact(contact.id, account, case when created then 'CREATED' else 'VERIFIED' end);
    return 'LINKED';
  end if;

  if contact.account_id is not null then
    perform app_private.link_quick_match_contact(contact.id, contact.account_id, contact.link_basis);
    return 'LINKED';
  end if;

  select coalesce(array_agg(details.account_id), '{}') into candidates
  from public.account_details details where details.contact_phone = contact.phone;
  if cardinality(candidates) > 1 then
    -- A shared family number: only a matching name settles it.
    select coalesce(array_agg(profile.id), '{}') into candidates
    from public.profiles profile where profile.id = any(candidates)
      and app_private.normalize_person_name(profile.display_name) = app_private.normalize_person_name(contact.display_name);
    if cardinality(candidates) <> 1 then
      update app_private.quick_match_contacts set status = 'WAITING', locked_at = null, updated_at = now() where id = contact.id;
      return 'WAITING';
    end if;
  end if;
  if cardinality(candidates) = 1 then
    perform app_private.link_quick_match_contact(contact.id, candidates[1], 'CONTACT');
    return 'LINKED';
  end if;
  return 'CREATE';
end $$;

create function public.fail_quick_match_contact(p_contact_id uuid, p_error text)
returns void language sql security definer set search_path = '' as $$
  update app_private.quick_match_contacts set
    status = case when attempts >= 8 then 'FAILED' else 'PENDING' end,
    next_attempt_at = now() + least(interval '1 hour', interval '1 minute' * power(2, attempts)),
    locked_at = null, last_error = left(p_error, 100), updated_at = now()
  where id = p_contact_id and status = 'PROCESSING'
$$;

revoke all on function public.claim_quick_match_contacts(integer), public.resolve_quick_match_contact(uuid),
  public.fail_quick_match_contact(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_quick_match_contacts(integer), public.resolve_quick_match_contact(uuid),
  public.fail_quick_match_contact(uuid, text) to service_role;

-- ---------------------------------------------------------------------------
-- Queueing: numbers are processed only once the match really starts.
-- ---------------------------------------------------------------------------

create function app_private.request_quick_match_accounts()
returns void language plpgsql security definer set search_path = '' as $$
declare worker_url text; worker_secret text;
begin
  -- Someone has since verified a number that was unclear or only listed as contact.
  update app_private.quick_match_contacts contact set status = 'PENDING', attempts = 0, next_attempt_at = now(), updated_at = now()
  from auth.users u
  where (contact.status = 'WAITING' or (contact.status = 'LINKED' and contact.link_basis = 'CONTACT'))
    and u.phone_confirmed_at is not null and u.phone in (contact.phone, ltrim(contact.phone, '+'))
    and u.id is distinct from contact.account_id;

  if not exists (
    select 1 from app_private.quick_match_contacts
    where (status = 'PENDING' and next_attempt_at <= now())
      or (status = 'PROCESSING' and locked_at < now() - interval '5 minutes')
  ) then return; end if;
  select decrypted_secret into worker_url from vault.decrypted_secrets where name = 'quick_match_accounts_url';
  select decrypted_secret into worker_secret from vault.decrypted_secrets where name = 'quick_match_accounts_secret';
  if worker_url is null or worker_secret is null then return; end if;
  perform net.http_post(
    url := worker_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || worker_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
end $$;
revoke all on function app_private.request_quick_match_accounts() from public, anon, authenticated;

create function app_private.queue_quick_match_accounts()
returns trigger language plpgsql security definer set search_path = '' as $$
declare contact record;
begin
  for contact in
    select c.id, c.status, c.player_id, c.account_id from app_private.quick_match_contacts c
    where c.player_id in (select xi.player_id from public.match_xis xi where xi.match_id = new.id)
  loop
    if contact.status = 'LINKED' then
      perform app_private.add_quick_match_memberships(contact.player_id, contact.account_id);
    elsif contact.status in ('DRAFT', 'FAILED') then
      update app_private.quick_match_contacts set status = 'PENDING', attempts = 0, next_attempt_at = now(), updated_at = now()
      where id = contact.id;
    end if;
  end loop;
  return null;
end $$;
revoke all on function app_private.queue_quick_match_accounts() from public, anon, authenticated;
create trigger matches_queue_quick_match_accounts after update of status on public.matches
  for each row when (new.status = 'IN_PROGRESS' and old.status in ('SCHEDULED', 'SETUP'))
  execute function app_private.queue_quick_match_accounts();

-- The job needs the worker URL and its shared secret in Vault.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
    and exists (select 1 from pg_extension where extname = 'pg_net') then
    perform cron.schedule('sportstage-quick-match-accounts', '* * * * *', 'select app_private.request_quick_match_accounts()');
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Existing functions
-- ---------------------------------------------------------------------------

-- A quick match link alone must not hide a verified AuctionYodha record.
create or replace function app_private.resolve_auction_yodha_link(p_display_name text)
returns jsonb
language plpgsql security definer set search_path = public, auth
as $$
declare account_id_value uuid := (select auth.uid());
declare verified_email text;
declare verified_phone text;
declare contact_matches uuid[];
declare match_candidates jsonb;
declare match_method text;
begin
  if account_id_value is null then raise exception 'Authentication is required'; end if;
  if exists (select 1 from public.player_account_links where account_id = account_id_value and link_method not in ('QUICK_MATCH', 'EXISTING'))
    or (exists (select 1 from public.player_account_links where account_id = account_id_value)
      and not exists (select 1 from public.player_account_links where account_id = account_id_value and link_method = 'QUICK_MATCH')) then
    return jsonb_build_object('status', 'LINKED', 'player_ids', (
      select coalesce(jsonb_agg(player_id), '[]'::jsonb) from public.player_account_links where account_id = account_id_value
    ));
  end if;

  select case when email_confirmed_at is not null then lower(trim(email)) end,
         case when phone_confirmed_at is not null then regexp_replace(phone, '[^0-9+]', '', 'g') end
  into verified_email, verified_phone from auth.users where id = account_id_value;

  select coalesce(array_agg(distinct contact.player_id), '{}'::uuid[])
  into contact_matches
  from public.legacy_player_contacts contact
  left join public.player_account_links linked on linked.player_id = contact.player_id
  where linked.player_id is null and (
    (
      contact.email_verified and verified_email is not null
      and lower(trim(contact.email)) not like '%@phone.auctionyodha.local'
      and lower(trim(contact.email)) = verified_email
    ) or (
      contact.phone_verified and verified_phone is not null
      and lower(trim(contact.email)) like '%@phone.auctionyodha.local'
      and regexp_replace(contact.phone, '[^0-9+]', '', 'g') = verified_phone
    )
  );

  select coalesce(jsonb_agg(jsonb_build_object('player_id', player.id, 'display_name', player.display_name)), '[]'::jsonb)
  into match_candidates from public.players player where player.id = any(contact_matches);

  if cardinality(contact_matches) > 0 then
    select case
      when lower(trim(contact.email)) like '%@phone.auctionyodha.local' then 'PHONE'
      else 'EMAIL'
    end into match_method
    from public.legacy_player_contacts contact where contact.player_id = contact_matches[1];
  end if;

  if cardinality(contact_matches) = 1 then
    return jsonb_build_object('status', 'VERIFIED_MATCH', 'candidates', match_candidates, 'method', match_method);
  end if;
  if cardinality(contact_matches) > 1 then
    return jsonb_build_object('status', 'CONTACT_CONFLICT', 'candidates', match_candidates, 'method', match_method);
  end if;
  -- Only a quick match link and nothing to connect: the account is linked.
  if exists (select 1 from public.player_account_links where account_id = account_id_value) then
    return jsonb_build_object('status', 'LINKED', 'player_ids', (
      select coalesce(jsonb_agg(player_id), '[]'::jsonb) from public.player_account_links where account_id = account_id_value
    ));
  end if;
  return jsonb_build_object('status', 'NO_MATCH', 'candidates', '[]'::jsonb);
end;
$$;

notify pgrst, 'reload schema';
