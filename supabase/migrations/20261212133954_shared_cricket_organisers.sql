-- Shared cricket management uses the existing active ADMIN membership.
-- Ownership and access administration continue to use the original creator.
create function app_private.can_manage_cricket_tournament(p_tournament_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and exists (
    select 1 from public.tournaments t where t.id = p_tournament_id and (
      t.created_by = auth.uid() or exists (
        select 1 from public.tournament_members m where m.tournament_id = t.id
          and m.account_id = auth.uid() and m.role = 'ADMIN' and m.status = 'ACTIVE'
      )
    )
  )
$$;
revoke all on function app_private.can_manage_cricket_tournament(uuid) from public, anon;
grant execute on function app_private.can_manage_cricket_tournament(uuid) to authenticated;

create function public.get_cricket_tournament_access(p_tournament_id uuid)
returns text language sql stable security invoker set search_path = '' as $$
  select case when app_private.is_tournament_owner(p_tournament_id) then 'OWNER'
    when app_private.can_manage_cricket_tournament(p_tournament_id) then 'ADMIN' end
$$;
revoke all on function public.get_cricket_tournament_access(uuid) from public, anon;
grant execute on function public.get_cricket_tournament_access(uuid) to authenticated;

create function app_private.list_cricket_tournament_organisers(p_tournament_id uuid)
returns table(account_id uuid, display_name text, role text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not app_private.can_manage_cricket_tournament(p_tournament_id) then
    raise exception 'Organiser access required';
  end if;
  return query
    select p.id, p.display_name, 'OWNER'::text from public.tournaments t
      join public.profiles p on p.id = t.created_by where t.id = p_tournament_id
    union all
    select p.id, p.display_name, 'ADMIN'::text from public.tournament_members m
      join public.profiles p on p.id = m.account_id
      join public.tournaments t on t.id = m.tournament_id
      where m.tournament_id = p_tournament_id and m.role = 'ADMIN' and m.status = 'ACTIVE'
        and m.account_id <> t.created_by;
end
$$;
create function public.list_cricket_tournament_organisers(p_tournament_id uuid)
returns table(account_id uuid, display_name text, role text)
language sql security invoker set search_path = '' as $$
  select * from app_private.list_cricket_tournament_organisers(p_tournament_id)
$$;

create function app_private.search_cricket_tournament_organisers(p_tournament_id uuid, p_query text)
returns table(account_id uuid, display_name text, is_assigned boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not app_private.is_tournament_owner(p_tournament_id) then
    raise exception 'Only the tournament owner can manage organiser access';
  end if;
  if length(trim(coalesce(p_query, ''))) < 2 then return; end if;
  return query select p.id, p.display_name, exists (
    select 1 from public.tournament_members m where m.tournament_id = p_tournament_id
      and m.account_id = p.id and m.role = 'ADMIN' and m.status = 'ACTIVE'
  ) from public.profiles p
    where p.id <> auth.uid()
      and position(lower(trim(p_query)) in lower(p.display_name)) > 0
    order by lower(p.display_name), p.id limit 20;
end
$$;
create function public.search_cricket_tournament_organisers(p_tournament_id uuid, p_query text)
returns table(account_id uuid, display_name text, is_assigned boolean)
language sql security invoker set search_path = '' as $$
  select * from app_private.search_cricket_tournament_organisers(p_tournament_id, p_query)
$$;

create function app_private.set_cricket_tournament_organiser(p_tournament_id uuid, p_account_id uuid, p_enabled boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  -- Serialise grants, revocations and owner-driven tournament deletion.
  perform 1 from public.tournaments where id = p_tournament_id
    and created_by = auth.uid() for update;
  if not found then raise exception 'Only the tournament owner can manage organiser access'; end if;
  if p_account_id is null or p_enabled is null then raise exception 'Choose a member and access setting'; end if;
  if p_account_id = auth.uid() then raise exception 'The tournament owner retains owner access'; end if;
  if not exists(select 1 from public.profiles where id = p_account_id) then raise exception 'Member not found'; end if;
  if p_enabled then
    insert into public.tournament_members(tournament_id, account_id, role, status)
    values(p_tournament_id, p_account_id, 'ADMIN', 'ACTIVE')
    on conflict(tournament_id, account_id) do update set role = 'ADMIN', status = 'ACTIVE';
  else
    -- A separately assigned scorer keeps that explicit assignment.
    if exists(select 1 from public.tournament_scorers a join public.scorers s on s.id = a.scorer_id
      where a.tournament_id = p_tournament_id and s.profile_id = p_account_id and a.status = 'ACTIVE') then
      update public.tournament_members set role = 'SCORER', status = 'ACTIVE'
        where tournament_id = p_tournament_id and account_id = p_account_id and role = 'ADMIN';
    else
      delete from public.tournament_members where tournament_id = p_tournament_id
        and account_id = p_account_id and role = 'ADMIN';
    end if;
  end if;
end
$$;
create function public.set_cricket_tournament_organiser(p_tournament_id uuid, p_account_id uuid, p_enabled boolean)
returns void language sql security invoker set search_path = '' as $$
  select app_private.set_cricket_tournament_organiser(p_tournament_id, p_account_id, p_enabled)
$$;
revoke all on function app_private.list_cricket_tournament_organisers(uuid), public.list_cricket_tournament_organisers(uuid),
  app_private.search_cricket_tournament_organisers(uuid,text), public.search_cricket_tournament_organisers(uuid,text),
  app_private.set_cricket_tournament_organiser(uuid,uuid,boolean), public.set_cricket_tournament_organiser(uuid,uuid,boolean) from public, anon;
grant execute on function app_private.list_cricket_tournament_organisers(uuid), public.list_cricket_tournament_organisers(uuid),
  app_private.search_cricket_tournament_organisers(uuid,text), public.search_cricket_tournament_organisers(uuid,text),
  app_private.set_cricket_tournament_organiser(uuid,uuid,boolean), public.set_cricket_tournament_organiser(uuid,uuid,boolean) to authenticated;

-- Prevent management updates from changing the ownership used by access checks.
create function app_private.guard_cricket_tournament_owner()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.created_by is distinct from old.created_by then raise exception 'Tournament ownership cannot be changed'; end if;
  return new;
end
$$;
revoke all on function app_private.guard_cricket_tournament_owner() from public, anon, authenticated;
create trigger tournaments_guard_owner before update of created_by on public.tournaments
  for each row execute function app_private.guard_cricket_tournament_owner();

-- Tournament-created teams belong to the tournament owner. A co-organiser's
-- access to those teams therefore ends when their ADMIN membership is removed.
create function app_private.guard_cricket_team_ownership()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.tournament_id is not null and (
    new.tournament_id is distinct from old.tournament_id or new.entity_owner_id is distinct from old.entity_owner_id
    or new.source_team_id is distinct from old.source_team_id
  ) and auth.uid() is not null and pg_trigger_depth() = 1 then
    raise exception 'Tournament team ownership and entry cannot be changed';
  end if;
  if tg_op = 'INSERT' and new.tournament_id is not null and new.source_team_id is null then
    select created_by into new.entity_owner_id from public.tournaments where id = new.tournament_id;
  elsif tg_op = 'INSERT' and new.tournament_id is not null and new.source_team_id is not null then
    select entity_owner_id into new.entity_owner_id from public.teams where id = new.source_team_id;
  end if;
  return new;
end
$$;
revoke all on function app_private.guard_cricket_team_ownership() from public, anon, authenticated;
create trigger teams_guard_cricket_ownership before insert or update on public.teams
  for each row execute function app_private.guard_cricket_team_ownership();

create function app_private.can_manage_cricket_tournament_media(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.tournaments t
    where t.created_by::text = split_part(p_path, '/', 1)
      and (t.source_local_id = split_part(p_path, '/', 2) or t.id::text = split_part(p_path, '/', 2))
      and app_private.can_manage_cricket_tournament(t.id))
$$;
revoke all on function app_private.can_manage_cricket_tournament_media(text) from public, anon;
grant execute on function app_private.can_manage_cricket_tournament_media(text) to authenticated;
create policy tournament_media_organisers_select on storage.objects for select to authenticated
  using (bucket_id = 'tournament-media' and app_private.can_manage_cricket_tournament_media(name));
create policy tournament_media_organisers_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'tournament-media' and app_private.can_manage_cricket_tournament_media(name));
create policy tournament_media_organisers_update on storage.objects for update to authenticated
  using (bucket_id = 'tournament-media' and app_private.can_manage_cricket_tournament_media(name))
  with check (bucket_id = 'tournament-media' and app_private.can_manage_cricket_tournament_media(name));
create policy tournament_media_organisers_delete on storage.objects for delete to authenticated
  using (bucket_id = 'tournament-media' and app_private.can_manage_cricket_tournament_media(name));
alter policy tournament_media_update_own on storage.objects
  using (bucket_id = 'tournament-media' and owner_id = auth.uid()::text and split_part(name,'/',1) = auth.uid()::text)
  with check (bucket_id = 'tournament-media' and owner_id = auth.uid()::text and split_part(name,'/',1) = auth.uid()::text);
alter policy tournament_media_delete_own on storage.objects
  using (bucket_id = 'tournament-media' and owner_id = auth.uid()::text and split_part(name,'/',1) = auth.uid()::text);

create policy tournaments_update_organisers on public.tournaments for update to authenticated
  using (app_private.can_manage_cricket_tournament(id)) with check (app_private.can_manage_cricket_tournament(id));
create policy teams_insert_organisers on public.teams for insert to authenticated
  with check (app_private.can_manage_cricket_tournament(tournament_id));
create policy teams_update_organisers on public.teams for update to authenticated
  using (app_private.can_manage_cricket_tournament(tournament_id))
  with check (app_private.can_manage_cricket_tournament(tournament_id));

create policy registration_settings_organisers on public.tournament_registration_settings for select to authenticated
  using (app_private.can_manage_cricket_tournament(tournament_id));
create policy registrations_organisers on public.tournament_player_registrations for select to authenticated
  using (app_private.can_manage_cricket_tournament(tournament_id));
create policy registration_forms_organisers on public.tournament_registration_forms for select to authenticated
  using (app_private.can_manage_cricket_tournament(tournament_id));
create policy allocations_organisers on public.tournament_player_allocations for select to authenticated
  using (app_private.can_manage_cricket_tournament(tournament_id));
create policy team_applications_organisers on public.tournament_team_applications for select to authenticated
  using (app_private.can_manage_cricket_tournament(tournament_id));
create policy entry_invitations_organisers on public.tournament_entry_invitations for select to authenticated
  using (app_private.can_manage_cricket_tournament(tournament_id));

-- Fixture reads already allow members. Use the same live permission for writes.
alter policy fixture_stages_owner_write on public.fixture_stages
  using (app_private.can_manage_cricket_tournament(tournament_id))
  with check (app_private.can_manage_cricket_tournament(tournament_id));
alter policy fixture_groups_owner_write on public.fixture_groups
  using (exists(select 1 from public.fixture_stages s where s.id = stage_id and app_private.can_manage_cricket_tournament(s.tournament_id)))
  with check (exists(select 1 from public.fixture_stages s where s.id = stage_id and app_private.can_manage_cricket_tournament(s.tournament_id)));
alter policy fixture_matches_owner_write on public.fixture_matches
  using (exists(select 1 from public.fixture_stages s where s.id = stage_id and app_private.can_manage_cricket_tournament(s.tournament_id)))
  with check (exists(select 1 from public.fixture_stages s where s.id = stage_id and app_private.can_manage_cricket_tournament(s.tournament_id)));
alter policy brackets_owner_write on public.knockout_brackets
  using (exists(select 1 from public.fixture_stages s where s.id = stage_id and app_private.can_manage_cricket_tournament(s.tournament_id)))
  with check (exists(select 1 from public.fixture_stages s where s.id = stage_id and app_private.can_manage_cricket_tournament(s.tournament_id)));
alter policy tie_resolutions_owner_write on public.fixture_tie_resolutions
  using (exists(select 1 from public.fixture_stages s where s.id = stage_id and app_private.can_manage_cricket_tournament(s.tournament_id)))
  with check (exists(select 1 from public.fixture_stages s where s.id = stage_id and app_private.can_manage_cricket_tournament(s.tournament_id)));

create or replace function public.set_cricket_tournament_guest_viewing(p_tournament_id uuid, p_enabled boolean)
returns boolean language sql security invoker set search_path = ''
begin atomic
  update public.tournaments set guest_viewing = p_enabled
  where id = p_tournament_id and app_private.can_manage_cricket_tournament(id)
  returning guest_viewing;
end;


create or replace function app_private.search_available_scorers(
  p_tournament_id uuid,
  p_query text,
  p_limit integer default 20
) returns table (
  scorer_id uuid,
  account_id uuid,
  display_name text,
  avatar_url text,
  availability_status text,
  is_assigned boolean
)
language plpgsql stable security definer set search_path = public
as $$
begin
  if not (select app_private.can_manage_cricket_tournament(p_tournament_id)) then
    raise exception 'Only a tournament organiser can search scorers';
  end if;
  if length(trim(p_query)) < 2 then return; end if;

  return query
  select scorer.id, profile.id, profile.display_name, profile.avatar_url,
    coalesce(scorer.availability_status, 'AVAILABLE'),
    coalesce(assignment.status = 'ACTIVE', false)
  from public.profiles profile
  left join public.scorers scorer on scorer.profile_id = profile.id
  left join public.tournament_scorers assignment
    on assignment.scorer_id = scorer.id
    and assignment.tournament_id = p_tournament_id
  where profile.display_name ilike '%' || trim(p_query) || '%'
    and profile.id <> (select auth.uid())
  order by
    case when lower(profile.display_name) = lower(trim(p_query)) then 0 else 1 end,
    profile.display_name
  limit least(greatest(p_limit, 1), 30);
end;
$$;

create or replace function app_private.assign_tournament_scorer(
  p_tournament_id uuid,
  p_account_id uuid
) returns uuid
language plpgsql security definer set search_path = public
as $$
declare selected_scorer public.scorers%rowtype;
declare selected_assignment_id uuid;
begin
  if not (select app_private.can_manage_cricket_tournament(p_tournament_id)) then
    raise exception 'Only a tournament organiser can assign scorers';
  end if;
  if not exists (select 1 from public.profiles where id = p_account_id) then
    raise exception 'Wricket member not found';
  end if;

  insert into public.scorers(profile_id) values (p_account_id)
  on conflict (profile_id) do update set updated_at = now()
  returning * into selected_scorer;
  if selected_scorer.availability_status <> 'AVAILABLE' then
    raise exception 'This scorer is currently unavailable';
  end if;

  insert into public.tournament_scorers(tournament_id, scorer_id, assigned_by, status)
  values (p_tournament_id, selected_scorer.id, (select auth.uid()), 'ACTIVE')
  on conflict (tournament_id, scorer_id) do update
  set status = 'ACTIVE', assigned_by = excluded.assigned_by, updated_at = now()
  returning id into selected_assignment_id;

  insert into public.tournament_members(tournament_id, account_id, role, status)
  values (p_tournament_id, p_account_id, 'SCORER', 'ACTIVE')
  on conflict (tournament_id, account_id) do update set status = 'ACTIVE';
  return selected_assignment_id;
end;
$$;

create or replace function app_private.remove_tournament_scorer(
  p_tournament_id uuid,
  p_scorer_id uuid
) returns void
language plpgsql security definer set search_path = public
as $$
declare selected_account_id uuid;
begin
  if not (select app_private.can_manage_cricket_tournament(p_tournament_id)) then
    raise exception 'Only a tournament organiser can remove scorers';
  end if;
  select profile_id into selected_account_id from public.scorers where id = p_scorer_id;
  update public.tournament_scorers set status = 'REMOVED', updated_at = now()
  where tournament_id = p_tournament_id and scorer_id = p_scorer_id;
  delete from public.tournament_members
  where tournament_id = p_tournament_id and account_id = selected_account_id and role = 'SCORER';
end;
$$;

create or replace function app_private.update_team_logo(p_team_id uuid, p_logo_url text)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if (select auth.uid()) is null then raise exception 'Authentication is required'; end if;
  if nullif(trim(p_logo_url), '') is null then raise exception 'Team logo URL is required'; end if;
  if not exists (
    select 1
    from public.teams team
    left join public.tournaments tournament on tournament.id = team.tournament_id
    where team.id = p_team_id
      and (
        team.entity_owner_id = (select auth.uid())
        or app_private.can_manage_cricket_tournament(tournament.id)
        or exists (
          select 1 from public.team_account_members member
          where member.team_id = team.id
            and member.account_id = (select auth.uid())
            and member.role = 'CAPTAIN'
            and member.status = 'ACTIVE'
        )
      )
  ) then raise exception 'Only the team owner or active captain can update the team logo'; end if;
  update public.teams set logo_url = trim(p_logo_url), updated_at = now() where id = p_team_id;
end;
$$;

create or replace function app_private.get_tournament_organizer_contact(p_tournament_id uuid)
 RETURNS TABLE(display_name text, phone text)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select profile.display_name,
    case when app_private.can_manage_cricket_tournament(tournament.id) then tournament.organizer_phone else null end
  from public.tournaments tournament
  join public.profiles profile on profile.id = tournament.created_by
  where tournament.id = p_tournament_id and (select auth.uid()) is not null
$function$;

create or replace function public.enter_team_in_tournament(
  p_source_team_id uuid,
  p_tournament_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  source_team public.teams%rowtype;
  participation_id uuid;
  canonical_source_id uuid;
begin
  if (select auth.uid()) is null then raise exception 'Authentication is required'; end if;
  if not exists (
    select 1 from public.tournaments tournament
    where tournament.id = p_tournament_id
      and app_private.can_manage_cricket_tournament(tournament.id)
  ) then
    raise exception 'Only a tournament organiser can add participating teams';
  end if;

  select * into source_team from public.teams where id = p_source_team_id;
  if not found then raise exception 'Team not found'; end if;
  if not (
    source_team.entity_owner_id = (select auth.uid())
    or exists (
      select 1 from public.team_account_members member
      where member.team_id = source_team.id
        and member.account_id = (select auth.uid())
        and member.status = 'ACTIVE'
    )
  ) then
    raise exception 'You can only enter a team you own or belong to';
  end if;

  canonical_source_id := coalesce(source_team.source_team_id, source_team.id);
  if exists (
    select 1 from public.teams team
    where team.tournament_id = p_tournament_id
      and (team.id = canonical_source_id or team.source_team_id = canonical_source_id)
  ) then
    raise exception 'This team is already participating in the tournament';
  end if;

  insert into public.teams(
    tournament_id, name, short_name, color_hex, logo_url,
    entity_owner_id, source_team_id
  ) values (
    p_tournament_id, source_team.name, source_team.short_name,
    source_team.color_hex, source_team.logo_url,
    source_team.entity_owner_id, canonical_source_id
  ) returning id into participation_id;

  insert into public.team_players(
    team_id, player_id, jersey_no, is_captain, is_keeper, created_at
  )
  select participation_id, player_id, jersey_no, is_captain, is_keeper, now()
  from public.team_players
  where team_id = source_team.id
  on conflict (team_id, player_id) do nothing;

  insert into public.team_account_members(
    team_id, account_id, player_id, role, status, joined_at, updated_at
  )
  select participation_id, account_id, player_id, role, status, now(), now()
  from public.team_account_members
  where team_id = source_team.id and status = 'ACTIVE'
  on conflict (team_id, account_id) do nothing;

  return participation_id;
end;
$$;

create or replace function app_private.upsert_owned_fixture_matches(
  p_stage_id uuid,
  p_matches jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  tournament_id_value uuid;
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication is required to create fixtures';
  end if;
  if jsonb_typeof(p_matches) <> 'array' or jsonb_array_length(p_matches) = 0 then
    raise exception 'At least one fixture is required';
  end if;

  select stage.tournament_id into tournament_id_value
  from public.fixture_stages stage
  join public.tournaments tournament on tournament.id = stage.tournament_id
  where stage.id = p_stage_id
    and app_private.can_manage_cricket_tournament(tournament.id);
  if tournament_id_value is null then
    raise exception 'Only a tournament organiser can create fixtures';
  end if;

  if exists (
    select 1
    from jsonb_to_recordset(p_matches) as fixture(
      group_id uuid, team_a_id uuid, team_b_id uuid, round_id text,
      round integer, leg integer, weight numeric, status text,
      score_a integer, score_b integer
    )
    left join public.teams team_a on team_a.id = fixture.team_a_id
    left join public.teams team_b on team_b.id = fixture.team_b_id
    where fixture.team_a_id is null
      or fixture.team_b_id is not null and fixture.team_a_id = fixture.team_b_id
      or team_a.tournament_id is distinct from tournament_id_value
      or fixture.team_b_id is not null and team_b.tournament_id is distinct from tournament_id_value
      or coalesce(fixture.round, 0) < 1
      or coalesce(fixture.leg, 1) < 1
      or coalesce(fixture.status, 'SCHEDULED') not in ('SCHEDULED', 'LIVE', 'COMPLETED', 'WALKOVER')
  ) then
    raise exception 'Fixtures must contain valid tournament teams and match details';
  end if;

  insert into public.fixture_matches(
    stage_id, group_id, round_id, team_a_id, team_b_id,
    round, leg, weight, status, score_a, score_b
  )
  select
    p_stage_id, fixture.group_id, fixture.round_id, fixture.team_a_id, fixture.team_b_id,
    fixture.round, coalesce(fixture.leg, 1), fixture.weight,
    coalesce(fixture.status, 'SCHEDULED'), fixture.score_a, fixture.score_b
  from jsonb_to_recordset(p_matches) as fixture(
    group_id uuid, team_a_id uuid, team_b_id uuid, round_id text,
    round integer, leg integer, weight numeric, status text,
    score_a integer, score_b integer
  )
  on conflict (stage_id, round_id, team_a_id, team_b_id, leg) do nothing;
end;
$$;

create or replace function app_private.can_manage_tournament_sponsors(p_cricket uuid, p_sport uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and case
    when p_cricket is not null and p_sport is null then exists (
      select 1 from public.tournaments where id = p_cricket and app_private.can_manage_cricket_tournament(id)
    )
    when p_sport is not null and p_cricket is null then app_private.can_manage_sport_competition(p_sport)
    else false end
$$;

create or replace function app_private.remove_owned_tournament_team(p_tournament_id uuid, p_team_id uuid)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare removed_id uuid;
begin
  perform 1 from public.tournaments
  where id = p_tournament_id and app_private.can_manage_cricket_tournament(id) for update;
  if not found then raise exception 'Only the tournament organiser can remove a team'; end if;
  -- The row lock also serialises inserts holding a team foreign-key reference.
  perform 1 from public.teams where id = p_team_id and tournament_id = p_tournament_id for update;
  if not found then raise exception 'This team is no longer entered in this tournament'; end if;
  perform 1 from public.fixture_stages where tournament_id = p_tournament_id for update;
  delete from public.teams where id = p_team_id and tournament_id = p_tournament_id returning id into removed_id;
  return removed_id;
end;
$$;

create or replace function app_private.configure_tournament_registration(
  p_tournament_id uuid, p_entry_mode text, p_published boolean, p_open boolean,
  p_fee_required boolean, p_fee_label text, p_payment_instructions text
) returns void language plpgsql security definer set search_path = '' as $$
declare current_config public.tournament_registration_settings; has_applications boolean;
begin
  if (select auth.uid()) is null or not exists(select 1 from public.tournaments where id = p_tournament_id and app_private.can_manage_cricket_tournament(id)) then
    raise exception 'Only the tournament organiser can configure registrations';
  end if;
  select * into current_config from public.tournament_registration_settings where tournament_id = p_tournament_id for update;
  if not found then raise exception 'Registration settings unavailable'; end if;
  if p_entry_mode is null or p_entry_mode not in ('PLAYER_POOL','EXISTING_TEAMS') or p_published is null or p_open is null or p_fee_required is null then raise exception 'Invalid registration configuration'; end if;
  if p_open and not p_published then raise exception 'Publish the tournament before opening registration'; end if;
  has_applications := exists(select 1 from public.tournament_player_registrations where tournament_id = p_tournament_id)
    or exists(select 1 from public.tournament_team_applications where tournament_id = p_tournament_id);
  if p_entry_mode <> current_config.entry_mode and (has_applications or exists(select 1 from public.teams where tournament_id = p_tournament_id)) then raise exception 'Entry mode locks after the first application or team'; end if;
  if has_applications then
    if p_fee_required <> current_config.fee_required then raise exception 'Fee requirement locks after the first application'; end if;
    if not p_published then raise exception 'Close registration instead of unpublishing a tournament with applications'; end if;
  end if;
  if length(coalesce(p_fee_label,'')) > 120 or length(coalesce(p_payment_instructions,'')) > 1000 then raise exception 'Fee details are too long'; end if;
  if p_fee_required and length(trim(coalesce(p_fee_label,''))) = 0 then raise exception 'Describe the registration fee'; end if;
  update public.tournament_registration_settings set entry_mode = p_entry_mode,
    published_at = case when p_published then coalesce(published_at,now()) else null end,
    registration_open = p_open, fee_required = p_fee_required, fee_label = trim(coalesce(p_fee_label,'')),
    payment_instructions = trim(coalesce(p_payment_instructions,'')), updated_at = now() where tournament_id = p_tournament_id;
  if p_published then update public.tournaments set visibility = 'PUBLIC' where id = p_tournament_id; end if;
end $$;

create or replace function app_private.review_tournament_player_registration(p_registration_id uuid, p_status text, p_payment_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare application public.tournament_player_registrations;
begin
  select * into application from public.tournament_player_registrations where id = p_registration_id for update;
  if not found or (select auth.uid()) is null or not exists(select 1 from public.tournaments where id = application.tournament_id and app_private.can_manage_cricket_tournament(id)) then
    raise exception 'Only the tournament organiser can review registrations';
  end if;
  if p_status is not null then
    if p_status not in ('PENDING','APPROVED','REJECTED') or application.status = 'WITHDRAWN' then raise exception 'This application cannot be reviewed'; end if;
    update public.tournament_player_registrations set status = p_status, reviewed_by = (select auth.uid()), reviewed_at = now(), updated_at = now() where id = p_registration_id;
    insert into public.tournament_registration_events(registration_id, actor_id, kind, previous_value, next_value)
    values (p_registration_id, (select auth.uid()), 'REVIEWED', application.status, p_status);
  end if;
  if p_payment_status is not null then
    if (application.payment_required and p_payment_status not in ('PENDING','DONE')) or (not application.payment_required and p_payment_status <> 'NOT_REQUIRED') then
      raise exception 'Invalid payment flag for this application';
    end if;
    update public.tournament_player_registrations set payment_status = p_payment_status, payment_marked_by = (select auth.uid()), payment_marked_at = now(), updated_at = now() where id = p_registration_id;
    insert into public.tournament_registration_events(registration_id, actor_id, kind, previous_value, next_value)
    values (p_registration_id, (select auth.uid()), 'PAYMENT_MARKED', application.payment_status, p_payment_status);
  end if;
end $$;

create or replace function app_private.list_registered_tournament_players(p_tournament_id uuid)
returns table(registration_id uuid, player_id uuid, account_id uuid, display_name text, playing_role text, registered_at timestamptz)
language plpgsql security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null or not exists (
    select 1 from public.tournaments t join public.tournament_registration_settings c on c.tournament_id = t.id
    where t.id = p_tournament_id and (app_private.can_manage_cricket_tournament(t.id) or (t.visibility = 'PUBLIC' and c.published_at is not null))
  ) then raise exception 'Tournament registration directory is unavailable'; end if;
  return query select r.id, r.player_id, r.account_id, p.display_name, r.playing_role, r.created_at
    from public.tournament_player_registrations r join public.players p on p.id = r.player_id
    where r.tournament_id = p_tournament_id and r.status = 'APPROVED' order by lower(p.display_name), r.id;
end $$;

create or replace function app_private.create_tournament_entry_invitation(p_tournament_id uuid, p_placeholder_team_id uuid, p_target_account_id uuid, p_expires_hours integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare config public.tournament_registration_settings; placeholder public.teams; raw_token text; invite_id uuid; expiry timestamptz; invite_kind text;
begin
  if (select auth.uid()) is null or not exists(select 1 from public.tournaments where id = p_tournament_id and app_private.can_manage_cricket_tournament(id)) then raise exception 'Only the tournament organiser can create invitations'; end if;
  select * into config from public.tournament_registration_settings where tournament_id = p_tournament_id for update;
  if not found then raise exception 'Registration settings unavailable'; end if;
  if p_expires_hours is null or p_expires_hours not between 1 and 720 then raise exception 'Invite expiry must be between 1 and 720 hours'; end if;
  if p_placeholder_team_id is not null then
    select * into placeholder from public.teams where id = p_placeholder_team_id and tournament_id = p_tournament_id for update;
    if not found or placeholder.source_team_id is not null then raise exception 'Choose an organiser placeholder team'; end if;
    if exists(select 1 from public.team_account_members where team_id = placeholder.id and role = 'CAPTAIN' and status = 'ACTIVE')
      or exists(select 1 from public.team_players where team_id = placeholder.id and is_captain) then raise exception 'This team already has a captain'; end if;
    if p_target_account_id is not null and not exists(select 1 from public.profiles where id = p_target_account_id) then raise exception 'Captain account unavailable'; end if;
    invite_kind := 'CLAIM_CAPTAIN';
    update public.tournament_entry_invitations set revoked_at = now() where placeholder_team_id = placeholder.id and revoked_at is null and use_count = 0;
  else
    if p_target_account_id is not null then raise exception 'A team application link cannot reserve a captain'; end if;
    if config.entry_mode <> 'EXISTING_TEAMS' or config.published_at is null or not config.registration_open then raise exception 'Open team applications before creating an entry link'; end if;
    invite_kind := 'TEAM_APPLICATION';
  end if;
  -- UUID randomness avoids an extension dependency; only the digest persists.
  raw_token := replace(gen_random_uuid()::text,'-','') || left(replace(gen_random_uuid()::text,'-',''),16);
  expiry := now() + make_interval(hours => p_expires_hours);
  insert into public.tournament_entry_invitations(tournament_id,kind,placeholder_team_id,target_account_id,token_hash,expires_at,max_uses,created_by)
  values(p_tournament_id,invite_kind,p_placeholder_team_id,p_target_account_id,sha256(convert_to(raw_token,'UTF8')),expiry,
    case when invite_kind = 'CLAIM_CAPTAIN' then 1 else 64 end,(select auth.uid())) returning id into invite_id;
  return jsonb_build_object('invitation_id',invite_id,'token',raw_token,'expires_at',expiry);
end $$;

create or replace function app_private.revoke_tournament_entry_invitation(p_invitation_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare tournament_id_value uuid;
begin
  select tournament_id into tournament_id_value from public.tournament_entry_invitations where id = p_invitation_id;
  if (select auth.uid()) is null or not exists(select 1 from public.tournaments where id = tournament_id_value and app_private.can_manage_cricket_tournament(id)) then raise exception 'Only the tournament organiser can revoke invitations'; end if;
  perform 1 from public.tournament_registration_settings where tournament_id = tournament_id_value for update;
  update public.tournament_entry_invitations set revoked_at = coalesce(revoked_at,now()) where id = p_invitation_id;
end $$;

create or replace function app_private.review_tournament_team_application(p_application_id uuid,p_status text,p_payment_status text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare application public.tournament_team_applications; config public.tournament_registration_settings; source public.teams;
  tournament_id_value uuid; entry_id uuid; squad_limit integer;
begin
  select tournament_id into tournament_id_value from public.tournament_team_applications where id = p_application_id;
  if (select auth.uid()) is null or not exists(select 1 from public.tournaments where id = tournament_id_value and app_private.can_manage_cricket_tournament(id)) then raise exception 'Only the tournament organiser can review team applications'; end if;
  select * into config from public.tournament_registration_settings where tournament_id = tournament_id_value for update;
  select * into application from public.tournament_team_applications where id = p_application_id for update;
  if not found then raise exception 'Application unavailable'; end if;
  entry_id := application.entry_team_id;
  if p_status is not null then
    if p_status not in ('PENDING','APPROVED','REJECTED') or application.status = 'WITHDRAWN' then raise exception 'This application cannot be reviewed'; end if;
    if application.status = 'APPROVED' and p_status <> 'APPROVED' then raise exception 'Remove the approved team through tournament management'; end if;
    if application.status = 'APPROVED' and entry_id is null then raise exception 'This approved team entry was removed'; end if;
    if p_status = 'APPROVED' and application.status <> 'APPROVED' then
      if config.published_at is null or not config.registration_open or config.entry_mode <> 'EXISTING_TEAMS'
        or not exists(select 1 from public.tournaments where id = tournament_id_value and visibility = 'PUBLIC') then raise exception 'Open team applications before approving an entry'; end if;
      select * into source from public.teams where id = application.source_team_id and tournament_id is null and source_team_id is null for update;
      if not found then raise exception 'The source club is no longer available'; end if;
      if not (coalesce(source.entity_owner_id = application.account_id,false) or exists(select 1 from public.team_account_members where team_id = source.id and account_id = application.account_id and role = 'CAPTAIN' and status = 'ACTIVE')) then raise exception 'The applicant no longer manages this team'; end if;
      perform 1 from public.team_players where team_id = source.id for share;
      perform 1 from public.team_account_members where team_id = source.id for share;
      select players_per_team into squad_limit from public.tournaments where id = tournament_id_value;
      if (select count(*) from public.team_players where team_id = source.id) not between 1 and squad_limit then raise exception 'Review the team roster size before approval'; end if;
      if not exists(select 1 from public.team_account_members m join public.team_players p on p.team_id = m.team_id and p.player_id = m.player_id and p.is_captain where m.team_id = source.id and m.role = 'CAPTAIN' and m.status = 'ACTIVE') then raise exception 'Assign an active captain before approval'; end if;
      if exists(select 1 from public.team_players p join public.teams t on t.id = p.team_id where t.tournament_id = tournament_id_value and p.player_id in (select player_id from public.team_players where team_id = source.id)) then raise exception 'A roster player already plays for another tournament team'; end if;
      insert into public.teams(tournament_id,name,short_name,color_hex,logo_url,entity_owner_id,source_team_id)
        values(tournament_id_value,source.name,source.short_name,source.color_hex,source.logo_url,source.entity_owner_id,source.id) returning id into entry_id;
      insert into public.team_players(team_id,player_id,jersey_no,is_captain,is_keeper,created_at)
        select entry_id,player_id,jersey_no,is_captain,is_keeper,now() from public.team_players where team_id = source.id;
      insert into public.team_account_members(team_id,account_id,player_id,role,status,joined_at,updated_at)
        select entry_id,account_id,player_id,role,status,now(),now() from public.team_account_members where team_id = source.id and status = 'ACTIVE';
    end if;
    update public.tournament_team_applications set status = p_status,entry_team_id = entry_id,reviewed_by = (select auth.uid()),reviewed_at = now(),updated_at = now() where id = p_application_id;
    insert into public.tournament_team_application_events(application_id,actor_id,kind,previous_value,next_value) values(p_application_id,(select auth.uid()),'REVIEWED',application.status,p_status);
  end if;
  if p_payment_status is not null then
    if (application.payment_required and p_payment_status not in ('PENDING','DONE')) or (not application.payment_required and p_payment_status <> 'NOT_REQUIRED') then raise exception 'Invalid payment flag for this application'; end if;
    update public.tournament_team_applications set payment_status = p_payment_status,payment_marked_by = (select auth.uid()),payment_marked_at = now(),updated_at = now() where id = p_application_id;
    insert into public.tournament_team_application_events(application_id,actor_id,kind,previous_value,next_value) values(p_application_id,(select auth.uid()),'PAYMENT_MARKED',application.payment_status,p_payment_status);
  end if;
  return entry_id;
end $$;

create or replace function app_private.list_tournament_roster_players(p_tournament_id uuid)
returns table(player_id uuid,account_id uuid,display_name text,playing_role text,team_names text[])
language plpgsql security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null or not exists(select 1 from public.tournaments t join public.tournament_registration_settings c on c.tournament_id = t.id
    where t.id = p_tournament_id and (app_private.can_manage_cricket_tournament(t.id) or (t.visibility = 'PUBLIC' and c.published_at is not null))) then raise exception 'Tournament player directory unavailable'; end if;
  return query select p.id,p.profile_id,p.display_name,case when p.role in ('BAT','BOWL','AR','WK') then p.role else 'AR' end,
    array_agg(distinct t.name order by t.name) from public.teams t join public.team_players r on r.team_id = t.id join public.players p on p.id = r.player_id
    where t.tournament_id = p_tournament_id group by p.id,p.profile_id,p.display_name,p.role order by lower(p.display_name),p.id;
end $$;

create or replace function app_private.allocate_tournament_player(p_registration_id uuid,p_team_id uuid,p_captain_label boolean,p_icon_label boolean)
returns void language plpgsql security definer set search_path='' as $$
declare r public.tournament_player_registrations; old_team uuid; tour uuid; mode text;
begin
  select tournament_id into tour from public.tournament_player_registrations where id=p_registration_id;
  if (select auth.uid()) is null or not exists(select 1 from public.tournaments where id = tour and app_private.can_manage_cricket_tournament(id)) then
    raise exception 'Only the tournament organiser can allocate players'; end if;
  select entry_mode into mode from public.tournament_registration_settings where tournament_id=tour for update;
  select * into r from public.tournament_player_registrations where id=p_registration_id for update;
  if mode<>'PLAYER_POOL' or r.status<>'APPROVED' then raise exception 'Only approved pool players can be allocated'; end if;
  if p_captain_label is null or p_icon_label is null then raise exception 'Choose valid player labels'; end if;
  select team_id into old_team from public.tournament_player_allocations where registration_id=r.id;
  if p_team_id is not null and not exists(select 1 from public.teams where id=p_team_id and tournament_id=tour) then
    raise exception 'Choose a team in this tournament'; end if;
  if old_team is distinct from p_team_id and old_team is not null then
    if exists(select 1 from public.team_players where team_id=old_team and player_id=r.player_id and is_captain) then
      raise exception 'Remove the actual captain role before moving this player'; end if;
    delete from public.team_players where team_id=old_team and player_id=r.player_id;
    delete from public.team_account_members where team_id=old_team and account_id=r.account_id;
  end if;
  if p_team_id is null then return; end if;
  insert into public.tournament_player_allocations(registration_id,tournament_id,player_id,team_id,captain_label,icon_label,assigned_by)
    values(r.id,tour,r.player_id,p_team_id,p_captain_label,p_icon_label,(select auth.uid()))
    on conflict(registration_id) do update set team_id=excluded.team_id,captain_label=excluded.captain_label,
      icon_label=excluded.icon_label,assigned_by=excluded.assigned_by,updated_at=now();
  insert into public.team_players(team_id,player_id,is_captain) values(p_team_id,r.player_id,false) on conflict do nothing;
  insert into public.team_account_members(team_id,account_id,player_id,role,status)
    values(p_team_id,r.account_id,r.player_id,'PLAYER','ACTIVE')
    on conflict(team_id,account_id) do update set status='ACTIVE',updated_at=now();
end $$;

create or replace function app_private.configure_tournament_registration_form(p_tournament_id uuid,p_questions jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare q jsonb;
begin
  if (select auth.uid()) is null or not exists(select 1 from public.tournaments where id = p_tournament_id and app_private.can_manage_cricket_tournament(id)) then
    raise exception 'Only the tournament organiser can configure the form'; end if;
  perform 1 from public.tournament_registration_settings where tournament_id=p_tournament_id for update;
  if exists(select 1 from public.tournament_player_registrations where tournament_id=p_tournament_id)
    or exists(select 1 from public.tournament_team_applications where tournament_id=p_tournament_id) then
    raise exception 'The form locks after the first application'; end if;
  if p_questions is null or jsonb_typeof(p_questions)<>'array' then raise exception 'Choose a valid question list'; end if;
  if length(p_questions::text)>16000 then raise exception 'Keep the form within its size limit'; end if;
  if jsonb_array_length(p_questions)>8 then raise exception 'Use at most eight questions'; end if;
  for q in select value from jsonb_array_elements(p_questions) loop
    if jsonb_typeof(q)<>'object' or coalesce(q->>'id','')!~'^[a-zA-Z0-9_-]{1,64}$'
      or length(trim(coalesce(q->>'label',''))) not between 1 and 120
      or coalesce(q->>'type','') not in ('TEXT','CHOICE') or jsonb_typeof(q->'required') is distinct from 'boolean' then
      raise exception 'Each question needs an id, label, type and required flag'; end if;
    if q->>'type'='CHOICE' then
      if jsonb_typeof(q->'options') is distinct from 'array' then raise exception 'Choice questions need options'; end if;
      if jsonb_array_length(q->'options') not between 2 and 8 or exists(select 1 from jsonb_array_elements(q->'options') o
        where jsonb_typeof(o)<>'string' or length(trim(o#>>'{}')) not between 1 and 80)
        or (select count(*) from jsonb_array_elements(q->'options'))<>(select count(distinct value) from jsonb_array_elements(q->'options')) then
        raise exception 'Use two to eight distinct choice options'; end if;
    end if;
  end loop;
  if (select count(*) from jsonb_array_elements(p_questions))<>(select count(distinct value->>'id') from jsonb_array_elements(p_questions)) then
    raise exception 'Question ids must be unique'; end if;
  insert into public.tournament_registration_forms(tournament_id,questions) values(p_tournament_id,p_questions)
    on conflict(tournament_id) do update set questions=excluded.questions,updated_at=now();
end $$;

create or replace function app_private.edit_owned_cricket_fixture(
  p_fixture_id uuid, p_input jsonb, p_manual boolean default false
) returns void language plpgsql security definer set search_path = '' as $$
declare
  f public.fixture_matches%rowtype;
  s public.fixture_stages%rowtype;
  m public.matches%rowtype;
  a uuid := (p_input->>'team_a_id')::uuid;
  b uuid := (p_input->>'team_b_id')::uuid;
  g uuid := nullif(p_input->>'group_id', '')::uuid;
  r integer;
  rn text;
begin
  select stage.* into s from public.fixture_stages stage
    join public.fixture_matches fixture on fixture.stage_id = stage.id where fixture.id = p_fixture_id;
  if s.id is null or auth.uid() is null then raise exception 'Fixture is unavailable'; end if;
  perform 1 from public.tournaments where id = s.tournament_id and app_private.can_manage_cricket_tournament(id) for update;
  if not found then raise exception 'Only a tournament organiser can edit fixtures'; end if;
  -- Match setup/scoring also locks the canonical row. Whichever wins is observed here.
  select * into m from public.matches where fixture_match_id = p_fixture_id for update;
  select * into f from public.fixture_matches where id = p_fixture_id for update;
  if f.status <> 'SCHEDULED' or (m.id is not null and m.status::text <> 'SCHEDULED') then
    raise exception 'Only an unstarted fixture can be edited.';
  end if;
  if a is null or a = b then raise exception 'Select two different tournament teams'; end if;
  if not exists (select 1 from public.teams where id = a and tournament_id = s.tournament_id)
    or (b is not null and not exists (select 1 from public.teams where id = b and tournament_id = s.tournament_id)) then
    raise exception 'Both teams must belong to this tournament';
  end if;
  if p_manual then
    if not coalesce((s.config->>'manual')::boolean, false) then raise exception 'Only manual fixtures can be edited here.'; end if;
    r := (p_input->>'round')::integer;
    rn := coalesce(nullif(trim(p_input->>'round_id'), ''), 'MANUAL_R' || r);
    if r is null or r < 1 or b is null then raise exception 'Choose both teams and a valid round'; end if;
    if s.type = 'GROUP' and not exists (select 1 from public.fixture_groups where id = g and stage_id = s.id and a = any(team_ids) and b = any(team_ids)) then
      raise exception 'Both teams must belong to the selected group';
    end if;
    if exists (select 1 from public.fixture_matches where stage_id = s.id and id <> f.id and round = r
      and (team_a_id in (a,b) or team_b_id in (a,b))) then
      raise exception 'A selected team already has a fixture in this round.';
    end if;
    if s.type = 'KNOCKOUT' and exists (select 1 from public.fixture_matches where stage_id = s.id and id <> f.id
      and ((round = r and round_id <> rn) or (round_id = rn and round <> r))) then
      raise exception 'Use one round order for each knockout round name.';
    end if;
  else
    r := f.round; rn := f.round_id; g := f.group_id;
    if a is distinct from f.team_a_id or b is distinct from f.team_b_id then
      raise exception 'Change pairings through the manual fixture editor';
    end if;
  end if;
  update public.matches set team_a_id = a, team_b_id = b,
    scheduled_at = case when p_manual then scheduled_at else (p_input->>'scheduled_at')::timestamptz end,
    venue = case when p_manual then venue else nullif(trim(p_input->>'venue'), '') end, updated_at = now()
    where id = m.id;
  update public.fixture_matches set team_a_id = a, team_b_id = b,
    group_id = case when s.type = 'GROUP' then g else null end, round = r, round_id = rn, updated_at = now()
    where id = f.id;
end $$;

create or replace function app_private.reset_owned_cricket_fixtures(p_tournament_id uuid, p_knockout_only boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare selected_ids uuid[];
begin
  perform 1 from public.tournaments where id = p_tournament_id and app_private.can_manage_cricket_tournament(id) for update;
  if not found then raise exception 'Only a tournament organiser can reset fixtures'; end if;
  select array_agg(id) into selected_ids from public.fixture_stages where tournament_id = p_tournament_id
    and (not p_knockout_only or type = 'KNOCKOUT');
  if selected_ids is null then return; end if;
  perform 1 from public.matches where fixture_match_id in (select id from public.fixture_matches where stage_id = any(selected_ids)) order by id for update;
  if exists (select 1 from public.matches where fixture_match_id in (select id from public.fixture_matches where stage_id = any(selected_ids))
    and status::text not in ('SCHEDULED','SETUP','TOSS')) then
    raise exception 'Fixtures cannot be reset after a match has started or been completed.';
  end if;
  delete from public.fixture_stages where id = any(selected_ids);
end $$;

create or replace function app_private.commit_owned_cricket_bracket(p_stage_id uuid, p_bracket jsonb, p_matches jsonb, p_config jsonb default '{}')
returns void language plpgsql security definer set search_path = '' as $$
declare s public.fixture_stages%rowtype; row_value jsonb;
begin
  select * into s from public.fixture_stages where id = p_stage_id;
  perform 1 from public.tournaments where id = s.tournament_id and app_private.can_manage_cricket_tournament(id) for update;
  if not found then raise exception 'Only a tournament organiser can generate a bracket'; end if;
  if s.type <> 'KNOCKOUT' or jsonb_typeof(p_bracket->'rounds') <> 'array' or jsonb_array_length(p_bracket->'rounds') > 16 then raise exception 'Invalid knockout bracket'; end if;
  -- Concurrent refreshes must agree on participants; canonical IDs already exist on retry.
  for row_value in select value from jsonb_array_elements(p_matches) loop
    if exists (select 1 from public.fixture_matches where stage_id = s.id and round_id = row_value->>'round_id'
      and round = (row_value->>'round')::integer)
      and not exists (select 1 from public.fixture_matches where stage_id = s.id and round_id = row_value->>'round_id'
        and team_a_id = (row_value->>'team_a_id')::uuid and team_b_id is not distinct from (row_value->>'team_b_id')::uuid) then
      raise exception 'Bracket changed on another device. Reload before continuing.';
    end if;
  end loop;
  perform app_private.upsert_owned_fixture_matches(s.id, p_matches);
  insert into public.knockout_brackets(stage_id, rounds, seeding_source, bracket_size, byes)
    values(s.id, p_bracket->'rounds', p_bracket->>'seedingSource', (p_bracket->>'bracketSize')::integer, coalesce((p_bracket->>'byes')::integer,0))
    on conflict(stage_id) do update set rounds = excluded.rounds, updated_at = now();
  update public.fixture_stages set config = config || coalesce(p_config,'{}'), status = case when status = 'COMPLETED' then status else 'IN_PROGRESS' end where id = s.id;
end $$;

create or replace function app_private.commit_owned_cricket_fixture_plan(p_tournament_id uuid, p_plan jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  stage_value jsonb := p_plan->'stage';
  stage_id_value uuid := (stage_value->>'id')::uuid;
  old_stage public.fixture_stages%rowtype;
  group_value jsonb;
  group_ids uuid[] := '{}';
  requested_team_ids uuid[];
  assigned_team_ids uuid[] := '{}';
  parent_id uuid := nullif(stage_value->>'depends_on_stage_id','')::uuid;
  plan_hash text := md5(p_plan::text);
begin
  if jsonb_typeof(p_plan) is distinct from 'object' or jsonb_typeof(p_plan->'stage') is distinct from 'object'
    or jsonb_typeof(p_plan->'groups') is distinct from 'array' or jsonb_typeof(p_plan->'matches') is distinct from 'array'
    or jsonb_typeof(p_plan->'teamIds') is distinct from 'array' then raise exception 'Invalid fixture plan'; end if;
  perform 1 from public.tournaments where id = p_tournament_id and app_private.can_manage_cricket_tournament(id) for update;
  if not found then raise exception 'Only a tournament organiser can generate fixtures'; end if;
  select * into old_stage from public.fixture_stages where id = stage_id_value;
  if old_stage.id is not null and old_stage.tournament_id <> p_tournament_id then raise exception 'Stage belongs to another tournament'; end if;
  if old_stage.id is not null and old_stage.creation_request_hash is not null then
    if old_stage.tournament_id <> p_tournament_id or old_stage.creation_request_hash <> plan_hash then raise exception 'Fixture request ID was reused with different details'; end if;
    return;
  end if;
  select array_agg(value::uuid) into requested_team_ids from jsonb_array_elements_text(p_plan->'teamIds');
  if cardinality(requested_team_ids) < 2 or cardinality(requested_team_ids) > 128
    or cardinality(requested_team_ids) <> (select count(distinct id) from unnest(requested_team_ids) id)
    or exists(select 1 from unnest(requested_team_ids) requested(id) where not exists(select 1 from public.teams where teams.id = requested.id and tournament_id = p_tournament_id)) then
    raise exception 'Select eligible tournament teams';
  end if;
  if parent_id is null then
    if exists(select 1 from public.fixture_stages where tournament_id = p_tournament_id) then raise exception 'Fixtures have already been generated for this tournament'; end if;
    if exists(select 1 from public.teams where tournament_id = p_tournament_id and not id = any(requested_team_ids)) then raise exception 'The tournament team list changed. Reload before generating.'; end if;
  else
    if not exists(select 1 from public.fixture_stages where id = parent_id and tournament_id = p_tournament_id and type = 'GROUP') then raise exception 'Generate group fixtures first'; end if;
    if not exists(select 1 from public.fixture_matches where stage_id = parent_id) or exists(
      select 1 from public.fixture_matches f left join public.matches m on m.fixture_match_id = f.id where f.stage_id = parent_id
        and (f.status not in ('COMPLETED','WALKOVER') or (m.id is not null and m.status::text not in ('COMPLETED','ABANDONED')))
    ) then raise exception 'Every group match must be completed before generating knockouts'; end if;
    if old_stage.id is not null and (old_stage.tournament_id <> p_tournament_id or old_stage.type <> 'KNOCKOUT'
      or exists(select 1 from public.fixture_matches where stage_id = old_stage.id)
      or exists(select 1 from public.knockout_brackets where stage_id = old_stage.id)) then raise exception 'Knockout fixtures have already been generated'; end if;
  end if;
  if old_stage.id is null then
    insert into public.fixture_stages(id,tournament_id,stage_order,type,config,depends_on_stage_id,creation_request_hash)
      values(stage_id_value,p_tournament_id,(stage_value->>'stage_order')::integer,stage_value->>'type',stage_value->'config',parent_id,plan_hash);
  else
    update public.fixture_stages set config = stage_value->'config', depends_on_stage_id = parent_id, creation_request_hash = plan_hash where id = stage_id_value;
  end if;
  if jsonb_typeof(p_plan->'groups') <> 'array' or jsonb_array_length(p_plan->'groups') > 128 then raise exception 'Invalid group plan'; end if;
  for group_value in select value from jsonb_array_elements(p_plan->'groups') loop
    if stage_value->>'type' <> 'GROUP' or exists(select 1 from jsonb_array_elements_text(group_value->'team_ids') id
      where not id::uuid = any(requested_team_ids) or id::uuid = any(assigned_team_ids)) then raise exception 'Invalid or duplicate group assignment'; end if;
    select assigned_team_ids || coalesce(array_agg(value::uuid),'{}') into assigned_team_ids from jsonb_array_elements_text(group_value->'team_ids');
    insert into public.fixture_groups(id,stage_id,name,team_ids) values((group_value->>'id')::uuid,stage_id_value,group_value->>'name',array(select value::uuid from jsonb_array_elements_text(group_value->'team_ids')));
    group_ids := array_append(group_ids,(group_value->>'id')::uuid);
  end loop;
  if stage_value->>'type' = 'GROUP' and (cardinality(assigned_team_ids) <> cardinality(requested_team_ids)
    or cardinality(assigned_team_ids) <> (select count(distinct id) from unnest(assigned_team_ids) id)) then raise exception 'Assign every team to a group'; end if;
  if jsonb_typeof(p_plan->'matches') <> 'array' or jsonb_array_length(p_plan->'matches') > 10000 then raise exception 'Invalid fixture plan'; end if;
  if exists(select 1 from jsonb_array_elements(p_plan->'matches') fixture where
    (stage_value->>'type' = 'GROUP' and not exists(select 1 from public.fixture_groups where id = (fixture->>'group_id')::uuid and stage_id = stage_id_value
      and (fixture->>'team_a_id')::uuid = any(team_ids) and (fixture->>'team_b_id')::uuid = any(team_ids)))
    or (fixture->>'status' <> 'SCHEDULED' and not (fixture->>'status' = 'WALKOVER' and fixture->>'team_b_id' is null))
  ) then raise exception 'Fixture plan must contain eligible unstarted pairings'; end if;
  if p_plan->'bracket' is not null and p_plan->'bracket' <> 'null'::jsonb then
    perform app_private.commit_owned_cricket_bracket(stage_id_value,p_plan->'bracket',p_plan->'matches',stage_value->'config');
  else
    perform app_private.upsert_owned_fixture_matches(stage_id_value,p_plan->'matches');
    update public.fixture_stages set status = 'IN_PROGRESS' where id = stage_id_value;
  end if;
  if parent_id is not null then update public.fixture_stages set status = 'COMPLETED' where id = parent_id; end if;
end $$;

create or replace function app_private.delete_owned_cricket_fixture(p_fixture_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare tournament uuid;
begin
  select s.tournament_id into tournament from public.fixture_stages s
    join public.fixture_matches f on f.stage_id = s.id where f.id = p_fixture_id;
  if tournament is null then return; end if;
  perform 1 from public.tournaments where id = tournament and app_private.can_manage_cricket_tournament(id) for update;
  if not found then raise exception 'Only a tournament organiser can remove fixtures'; end if;
  -- Match before fixture: same lock order as scoring and fixture edits.
  perform 1 from public.matches where fixture_match_id = p_fixture_id for update;
  delete from public.fixture_matches where id = p_fixture_id;
end $$;

notify pgrst, 'reload schema';
