-- Import final squads from AuctionYodha. Only the auction-yodha-import Edge
-- Function may call these functions: it has verified the signed-in organiser
-- (p_actor) and read the squads from AuctionYodha itself, so a client can never
-- supply its own squads or pick a tournament it does not manage there.

create table public.tournament_auction_links (
  tournament_id uuid primary key references public.tournaments(id) on delete cascade,
  external_tournament_id text not null unique check (length(external_tournament_id) between 1 and 200),
  external_name text not null default '' check (length(external_name) <= 200),
  external_auction_id text not null check (length(external_auction_id) between 1 and 200),
  squad_version integer not null default 0,
  linked_by uuid references public.profiles(id) on delete set null,
  linked_at timestamptz not null default now(),
  last_imported_at timestamptz not null default now()
);
create index tournament_auction_links_actor_idx on public.tournament_auction_links(linked_by);

create table public.tournament_auction_teams (
  tournament_id uuid not null references public.tournament_auction_links(tournament_id) on delete cascade,
  external_team_id text not null,
  team_id uuid not null unique references public.teams(id) on delete cascade,
  primary key (tournament_id, external_team_id)
);

-- external_team_id is the squad at the last import. A player who is now somewhere
-- else in SportStage was moved by an organiser, and that edit is kept.
create table public.tournament_auction_players (
  tournament_id uuid not null references public.tournament_auction_links(tournament_id) on delete cascade,
  external_player_id text not null,
  registration_id uuid not null unique references public.tournament_player_registrations(id) on delete cascade,
  external_team_id text not null,
  primary key (tournament_id, external_player_id)
);

alter table public.tournament_auction_links enable row level security;
alter table public.tournament_auction_teams enable row level security;
alter table public.tournament_auction_players enable row level security;
revoke all on public.tournament_auction_links, public.tournament_auction_teams, public.tournament_auction_players from anon, authenticated;
grant select on public.tournament_auction_links to authenticated;
create policy auction_links_organisers on public.tournament_auction_links for select to authenticated
  using (app_private.can_manage_cricket_tournament(tournament_id));

alter table public.tournament_player_import_batches
  drop constraint tournament_player_import_batches_source_check,
  add constraint tournament_player_import_batches_source_check check (source in ('SIMPLE','TEMPLATE','AUCTION_YODHA'));

-- The Edge Function connects as service_role. Acting as the organiser for this
-- transaction reuses the same permission checks and audit trail as the app.
create function app_private.act_as_auction_importer(p_actor uuid, p_tournament_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_actor::text, ''), true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', p_actor, 'role', 'authenticated')::text, true);
  if p_actor is null or not app_private.can_manage_cricket_tournament(p_tournament_id) then
    raise exception 'Only a tournament organiser can import from AuctionYodha'; end if;
  if not exists(select 1 from public.sport_feature_flags where feature_key = 'auction_yodha_import' and enabled) then
    raise exception 'AuctionYodha import is not available yet'; end if;
  if not exists(select 1 from public.tournament_registration_settings where tournament_id = p_tournament_id and entry_mode = 'PLAYER_POOL') then
    raise exception 'AuctionYodha import needs a player pool tournament'; end if;
end $$;

-- One row per player, with what an import would do:
--   NEW, ASSIGN, MOVE                    will be saved
--   UNCHANGED                            already in this team
--   INVALID_*                            details to fix first
--   EDITED_HERE, TEAM_PLAYED, BACKED_OUT, NOT_APPROVED, DUPLICATE, EXCLUDED  left alone
create function app_private.plan_auction_squads(p_tournament_id uuid, p_squads jsonb)
returns table(external_team_id text, external_player_id text, person jsonb, target_team_id uuid, status text, registration_id uuid, current_team_id uuid)
language plpgsql stable security definer set search_path = '' as $$
declare
  team jsonb; target uuid; target_played boolean; r public.tournament_player_registrations; mapped_team text;
  used uuid[] := '{}'; seen text[] := '{}'; identity text; was_mapped boolean;
begin
  for team in select value from jsonb_array_elements(p_squads->'teams') loop
    external_team_id := team->>'id';
    select t.team_id into target from public.tournament_auction_teams t
      where t.tournament_id = p_tournament_id and t.external_team_id = team->>'id';
    target := coalesce(target, nullif(team->>'targetTeamId', '')::uuid);
    target_played := target is not null and app_private.tournament_team_has_played(target);
    for person in select value from jsonb_array_elements(team->'players') loop
      external_player_id := person->>'id'; target_team_id := target; current_team_id := null; mapped_team := null; r := null;
      select m.external_team_id, m.registration_id into mapped_team, registration_id from public.tournament_auction_players m
        where m.tournament_id = p_tournament_id and m.external_player_id = person->>'id';
      was_mapped := found;
      if was_mapped then
        select * into r from public.tournament_player_registrations where id = registration_id;
      else
        status := app_private.import_player_issue(person->>'name', person->>'role', person->>'phone', person->>'email');
        if coalesce((person->>'excluded')::boolean, false) then status := 'EXCLUDED'; end if;
        if status is not null then registration_id := null; return next; continue; end if;
        identity := app_private.registration_phone_e164(person->>'phone') || '|' || app_private.registration_identity_name(person->>'name');
        if identity = any(seen) then registration_id := null; status := 'DUPLICATE'; return next; continue; end if;
        seen := array_append(seen, identity);
        select * into r from public.tournament_player_registrations x where x.tournament_id = p_tournament_id
          and x.contact_phone_e164 = app_private.registration_phone_e164(person->>'phone')
          and x.identity_name = app_private.registration_identity_name(person->>'name');
        registration_id := r.id;
      end if;
      select a.team_id into current_team_id from public.tournament_player_allocations a where a.registration_id = r.id;
      status := case
        when coalesce((person->>'excluded')::boolean, false) then 'EXCLUDED'
        when r.id is null then case when target_played then 'TEAM_PLAYED' else 'NEW' end
        when r.id = any(used) or (not was_mapped and exists(select 1 from public.tournament_auction_players m
          where m.registration_id = r.id)) then 'DUPLICATE'
        when r.status = 'BACKED_OUT' then 'BACKED_OUT'
        when r.status <> 'APPROVED' then 'NOT_APPROVED'
        when current_team_id = target then 'UNCHANGED'
        when current_team_id is null and was_mapped then 'EDITED_HERE'
        when current_team_id is not null and (mapped_team is null or not exists(select 1 from public.tournament_auction_teams t
          where t.tournament_id = p_tournament_id and t.external_team_id = mapped_team and t.team_id = current_team_id)
          or exists(select 1 from public.team_players tp where tp.team_id = current_team_id and tp.player_id = r.player_id and tp.is_captain))
          then 'EDITED_HERE'
        when target_played or (current_team_id is not null and app_private.tournament_team_has_played(current_team_id)) then 'TEAM_PLAYED'
        when current_team_id is null then 'ASSIGN'
        else 'MOVE' end;
      if r.id is not null then used := array_append(used, r.id); end if;
      return next;
    end loop;
  end loop;
end $$;

-- Problems that stop the whole import, worded for the organiser.
create function app_private.auction_squad_blockers(p_tournament_id uuid, p_squads jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare problems jsonb := '[]'; tour public.tournaments; link public.tournament_auction_links; extra integer; existing integer; item record;
begin
  select * into tour from public.tournaments where id = p_tournament_id;
  select * into link from public.tournament_auction_links where tournament_id = p_tournament_id;
  if found and (link.external_tournament_id <> p_squads#>>'{tournament,id}' or link.external_auction_id <> p_squads#>>'{auction,id}') then
    problems := problems || to_jsonb(format('This tournament is already linked to another AuctionYodha auction ("%s").', link.external_name)); end if;
  if exists(select 1 from public.tournament_auction_links where external_tournament_id = p_squads#>>'{tournament,id}' and tournament_id <> p_tournament_id) then
    problems := problems || to_jsonb('This auction was already imported into another SportStage tournament.'::text); end if;
  select count(*) into existing from public.teams where tournament_id = p_tournament_id;
  select count(*) into extra from jsonb_array_elements(p_squads->'teams') t where nullif(t->>'targetTeamId','') is null
    and not exists(select 1 from public.tournament_auction_teams m where m.tournament_id = p_tournament_id and m.external_team_id = t->>'id');
  if tour.planned_team_count is not null and extra > 0 and existing + extra > tour.planned_team_count then
    problems := problems || to_jsonb(format('This needs %s teams, but the tournament is set up for %s. Match teams below or raise the team count in tournament settings.',
      existing + extra, tour.planned_team_count)); end if;
  -- Final size = roster now, minus players leaving, plus players joining.
  for item in
    with plan as (select * from app_private.plan_auction_squads(p_tournament_id, p_squads) where plan_auction_squads.status in ('NEW','ASSIGN','MOVE'))
    select t->>'name' as name, (select count(*) from public.team_players tp where tp.team_id = p.target)
        - (select count(*) from plan where plan.status = 'MOVE' and plan.current_team_id = p.target) + p.joining as size
    from jsonb_array_elements(p_squads->'teams') t
      join (select external_team_id, min(target_team_id::text)::uuid as target, count(*) as joining from plan group by 1) p on p.external_team_id = t->>'id'
  loop
    if item.size > tour.players_per_team then
      problems := problems || to_jsonb(format('%s would have %s players, but squads are limited to %s. Raise the squad size in tournament settings.',
        item.name, item.size, tour.players_per_team)); end if;
  end loop;
  return problems;
end $$;

create function app_private.assert_auction_squads(p_tournament_id uuid, p_squads jsonb)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if jsonb_typeof(p_squads->'teams') is distinct from 'array' or coalesce(p_squads#>>'{tournament,id}', '') = ''
    or coalesce(p_squads#>>'{auction,id}', '') = '' or jsonb_array_length(p_squads->'teams') not between 1 and 64
    or (select coalesce(sum(jsonb_array_length(t->'players')), 0) from jsonb_array_elements(p_squads->'teams') t) > 1000 then
    raise exception 'The AuctionYodha squads could not be read'; end if;
  if (select count(*) <> count(distinct t->>'id') from jsonb_array_elements(p_squads->'teams') t)
    or (select count(*) <> count(distinct p->>'id') from jsonb_array_elements(p_squads->'teams') t, jsonb_array_elements(t->'players') p) then
    raise exception 'The AuctionYodha squads could not be read'; end if;
  if (select count(*) <> count(distinct t->>'targetTeamId') from jsonb_array_elements(p_squads->'teams') t where nullif(t->>'targetTeamId','') is not null) then
    raise exception 'Match each SportStage team only once'; end if;
  if exists(select 1 from jsonb_array_elements(p_squads->'teams') t where nullif(t->>'targetTeamId','') is not null
    and (not exists(select 1 from public.teams x where x.id = (t->>'targetTeamId')::uuid and x.tournament_id = p_tournament_id)
      or exists(select 1 from public.tournament_auction_teams m where m.team_id = (t->>'targetTeamId')::uuid and m.external_team_id <> t->>'id'))) then
    raise exception 'Choose an unmatched team from this tournament'; end if;
end $$;

create function public.auction_yodha_import_context(p_actor uuid, p_tournament_id uuid, p_external_tournament_ids text[])
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.act_as_auction_importer(p_actor, p_tournament_id);
  return jsonb_build_object(
    'linked', (select external_tournament_id from public.tournament_auction_links where tournament_id = p_tournament_id),
    'taken', coalesce((select jsonb_agg(external_tournament_id) from public.tournament_auction_links
      where external_tournament_id = any(p_external_tournament_ids) and tournament_id <> p_tournament_id), '[]'));
end $$;

create function public.preview_auction_yodha_import(p_actor uuid, p_tournament_id uuid, p_squads jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.act_as_auction_importer(p_actor, p_tournament_id);
  perform app_private.assert_auction_squads(p_tournament_id, p_squads);
  return jsonb_build_object(
    'blockers', app_private.auction_squad_blockers(p_tournament_id, p_squads),
    'teams', (select jsonb_agg(jsonb_build_object('id', t.value->>'id', 'name', t.value->>'name',
        'linkedTeamId', (select m.team_id from public.tournament_auction_teams m where m.tournament_id = p_tournament_id and m.external_team_id = t.value->>'id'),
        'targetTeamId', nullif(t.value->>'targetTeamId', '')) order by t.ordinality)
      from jsonb_array_elements(p_squads->'teams') with ordinality t),
    -- Teams already in this tournament that the organiser can match.
    'availableTeams', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name) order by lower(x.name), x.id) from public.teams x
      where x.tournament_id = p_tournament_id and not exists(select 1 from public.tournament_auction_teams m where m.team_id = x.id)), '[]'),
    'players', coalesce((select jsonb_agg(jsonb_build_object('id', p.external_player_id, 'teamId', p.external_team_id, 'status', p.status,
        'name', p.person->>'name', 'role', p.person->>'role', 'phone', p.person->>'phone', 'email', p.person->>'email',
        'isCaptain', coalesce((p.person->>'isCaptain')::boolean, false), 'isIcon', coalesce((p.person->>'isIcon')::boolean, false),
        'currentTeam', (select name from public.teams where id = p.current_team_id)))
      from app_private.plan_auction_squads(p_tournament_id, p_squads) p), '[]'),
    'removed', coalesce((select jsonb_agg(jsonb_build_object('name', pl.display_name, 'team', t.name) order by lower(pl.display_name))
      from public.tournament_auction_players m join public.tournament_player_registrations r on r.id = m.registration_id and r.status = 'APPROVED'
        join public.players pl on pl.id = r.player_id join public.tournament_player_allocations a on a.registration_id = r.id
        join public.teams t on t.id = a.team_id
      where m.tournament_id = p_tournament_id and not exists(select 1 from jsonb_array_elements(p_squads->'teams') s, jsonb_array_elements(s->'players') q
        where q->>'id' = m.external_player_id)), '[]'));
end $$;

create function public.import_auction_yodha_squads(p_actor uuid, p_tournament_id uuid, p_squads jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  config public.tournament_registration_settings; blockers jsonb; plan jsonb; batch uuid; team jsonb; new_team uuid; item record; reg uuid; clean_name text;
  teams_created integer := 0; imported integer := 0; assigned integer := 0; moved integer := 0; unchanged integer := 0; skipped jsonb := '[]';
begin
  perform app_private.act_as_auction_importer(p_actor, p_tournament_id);
  select * into config from public.tournament_registration_settings where tournament_id = p_tournament_id for update;
  perform app_private.assert_auction_squads(p_tournament_id, p_squads);
  blockers := app_private.auction_squad_blockers(p_tournament_id, p_squads);
  if jsonb_array_length(blockers) > 0 then raise exception '%', blockers->>0; end if;

  begin
    insert into public.tournament_auction_links(tournament_id, external_tournament_id, external_name, external_auction_id, squad_version, linked_by)
      values(p_tournament_id, p_squads#>>'{tournament,id}', left(coalesce(p_squads#>>'{tournament,name}', ''), 200), p_squads#>>'{auction,id}',
        coalesce((p_squads->>'squadVersion')::integer, 0), p_actor)
      on conflict (tournament_id) do update set external_name = excluded.external_name, 
        squad_version = excluded.squad_version, last_imported_at = now();
  exception when unique_violation then raise exception 'This auction was already imported into another SportStage tournament.';
  end;

  for team in select value from jsonb_array_elements(p_squads->'teams') loop
    if exists(select 1 from public.tournament_auction_teams m where m.tournament_id = p_tournament_id and m.external_team_id = team->>'id') then continue; end if;
    new_team := nullif(team->>'targetTeamId', '')::uuid;
    if new_team is null then
      clean_name := left(regexp_replace(btrim(coalesce(team->>'name', '')), '\s+', ' ', 'g'), 80);
      if clean_name = '' then clean_name := 'Team'; end if;
      insert into public.teams(tournament_id, name, short_name, color_hex, logo_url)
        values(p_tournament_id, clean_name, upper(left(regexp_replace(clean_name, '\s', '', 'g'), 3)),
          case when team->>'color' ~ '^#[0-9A-Fa-f]{6}$' then team->>'color' else '#2563EB' end,
          case when team->>'logoUrl' ~ '^https://[^\s@]+$' and length(team->>'logoUrl') <= 2048 then team->>'logoUrl' end)
        returning id into new_team;
      teams_created := teams_created + 1;
    end if;
    insert into public.tournament_auction_teams(tournament_id, external_team_id, team_id) values(p_tournament_id, team->>'id', new_team);
  end loop;

  insert into public.tournament_player_import_batches(tournament_id, imported_by, source, file_name, submitted_count)
    values(p_tournament_id, p_actor, 'AUCTION_YODHA', left(coalesce(p_squads#>>'{tournament,name}', ''), 200),
      (select sum(jsonb_array_length(t->'players')) from jsonb_array_elements(p_squads->'teams') t)) returning id into batch;

  -- The plan is fixed here. Moving players leave first, so two full teams can swap.
  select coalesce(jsonb_agg(to_jsonb(p)), '[]') into plan from app_private.plan_auction_squads(p_tournament_id, p_squads) p;
  for item in select * from jsonb_to_recordset(plan) as p(external_team_id text, external_player_id text, person jsonb, target_team_id uuid, status text, registration_id uuid) where p.status = 'MOVE' loop
    perform app_private.allocate_tournament_player(item.registration_id, null, false, false);
  end loop;
  for item in select * from jsonb_to_recordset(plan) as p(external_team_id text, external_player_id text, person jsonb, target_team_id uuid, status text, registration_id uuid) loop
    reg := item.registration_id;
    if item.status = 'NEW' then
      reg := app_private.create_imported_registration(config, batch, item.person->>'name', item.person->>'role', item.person->>'phone', item.person->>'email');
      imported := imported + 1;
    elsif item.status = 'ASSIGN' then assigned := assigned + 1;
    elsif item.status = 'MOVE' then moved := moved + 1;
    elsif item.status = 'UNCHANGED' then unchanged := unchanged + 1;
    else
      skipped := skipped || jsonb_build_object('id', item.external_player_id, 'name', item.person->>'name', 'reason', item.status);
      continue;
    end if;
    if item.status <> 'UNCHANGED' then
      perform app_private.allocate_tournament_player(reg, item.target_team_id, coalesce((item.person->>'isCaptain')::boolean, false),
        coalesce((item.person->>'isIcon')::boolean, false));
    end if;
    insert into public.tournament_auction_players(tournament_id, external_player_id, registration_id, external_team_id)
      values(p_tournament_id, item.external_player_id, reg, item.external_team_id)
      on conflict (tournament_id, external_player_id) do update set external_team_id = excluded.external_team_id;
  end loop;
  update public.tournament_player_import_batches set imported_count = imported, skipped_count = jsonb_array_length(skipped) where id = batch;
  return jsonb_build_object('teamsCreated', teams_created, 'imported', imported, 'assigned', assigned, 'moved', moved,
    'unchanged', unchanged, 'skipped', skipped);
end $$;

-- Off until both products are configured; also checked by the server functions above.
insert into public.sport_feature_flags(feature_key, enabled, rollout_percentage) values ('auction_yodha_import', false, 0);

revoke all on function app_private.act_as_auction_importer(uuid,uuid), app_private.plan_auction_squads(uuid,jsonb),
  app_private.auction_squad_blockers(uuid,jsonb), app_private.assert_auction_squads(uuid,jsonb),
  public.auction_yodha_import_context(uuid,uuid,text[]), public.preview_auction_yodha_import(uuid,uuid,jsonb),
  public.import_auction_yodha_squads(uuid,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.auction_yodha_import_context(uuid,uuid,text[]), public.preview_auction_yodha_import(uuid,uuid,jsonb),
  public.import_auction_yodha_squads(uuid,uuid,jsonb) to service_role;
notify pgrst, 'reload schema';
