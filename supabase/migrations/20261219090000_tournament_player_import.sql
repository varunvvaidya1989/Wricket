-- Excel player import, register-once identity, backouts and replacements.
-- Imported registrations have no account until the player claims them with a
-- verified phone. A person is their account, or phone + normalised name.

create table public.tournament_player_import_batches (
  id uuid primary key default gen_random_uuid(),
  tournament_id uuid not null references public.tournaments(id) on delete cascade,
  imported_by uuid references public.profiles(id) on delete set null,
  source text not null check (source in ('SIMPLE','TEMPLATE')),
  file_name text not null default '' check (length(file_name) <= 200),
  submitted_count integer not null default 0,
  imported_count integer not null default 0,
  skipped_count integer not null default 0,
  created_at timestamptz not null default now()
);
create index tournament_import_batches_tournament_idx on public.tournament_player_import_batches(tournament_id);
create index tournament_import_batches_actor_idx on public.tournament_player_import_batches(imported_by);
alter table public.tournament_player_import_batches enable row level security;
revoke all on public.tournament_player_import_batches from anon, authenticated;
grant select on public.tournament_player_import_batches to authenticated;
create policy import_batches_organisers on public.tournament_player_import_batches for select to authenticated
  using (app_private.can_manage_cricket_tournament(tournament_id));

alter table public.tournament_player_registrations
  alter column account_id drop not null,
  add column source text not null default 'SELF' check (source in ('SELF','IMPORT')),
  add column contact_email text check (length(contact_email) <= 254),
  add column contact_phone_e164 text,
  add column identity_name text,
  add column import_batch_id uuid references public.tournament_player_import_batches(id) on delete set null,
  add column claimed_at timestamptz,
  add column backed_out_at timestamptz,
  add column backed_out_by uuid references public.profiles(id) on delete set null,
  add column backout_reason text check (length(backout_reason) <= 300),
  add column replaces_registration_id uuid unique references public.tournament_player_registrations(id) on delete set null,
  add constraint registration_account_or_import check (account_id is not null or source = 'IMPORT'),
  drop constraint tournament_player_registrations_status_check,
  add constraint tournament_player_registrations_status_check
    check (status in ('PENDING','APPROVED','REJECTED','WITHDRAWN','BACKED_OUT'));
alter table public.tournament_registration_events
  drop constraint tournament_registration_events_kind_check,
  add constraint tournament_registration_events_kind_check check (kind in
    ('SUBMITTED','REVIEWED','PAYMENT_MARKED','WITHDRAWN','IMPORTED','CLAIMED','EDITED','BACKED_OUT','REINSTATED','REPLACED'));

-- Must match the client rule: international numbers stay, bare Indian mobiles get +91.
create function app_private.registration_phone_e164(p_phone text)
returns text language sql immutable set search_path = '' as $$
  select case
    when v ~ '^\+[1-9][0-9]{7,14}$' then v
    when v ~ '^[6-9][0-9]{9}$' then '+91' || v
    when v ~ '^0[6-9][0-9]{9}$' then '+91' || substr(v, 2)
    when v ~ '^91[6-9][0-9]{9}$' then '+' || v
  end from (select regexp_replace(coalesce(p_phone,''), '[^0-9+]', '', 'g') as v) digits
$$;
create function app_private.registration_identity_name(p_name text)
returns text language sql immutable set search_path = '' as $$
  select lower(regexp_replace(btrim(coalesce(p_name,'')), '\s+', ' ', 'g'))
$$;

update public.tournament_player_registrations r
set contact_phone_e164 = app_private.registration_phone_e164(r.contact_phone),
    identity_name = app_private.registration_identity_name(p.display_name)
from public.players p where p.id = r.player_id;

-- Register once is permanent: rejected, withdrawn and backed-out rows still count.
create unique index tournament_registration_once_identity
  on public.tournament_player_registrations(tournament_id, contact_phone_e164, identity_name)
  where contact_phone_e164 is not null;
create index tournament_registrations_claim_idx
  on public.tournament_player_registrations(contact_phone_e164) where account_id is null;
create index tournament_registrations_batch_idx on public.tournament_player_registrations(import_batch_id);
create index tournament_registrations_backed_out_by_idx on public.tournament_player_registrations(backed_out_by);

create function app_private.prepare_registration_identity() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.contact_phone_e164 := app_private.registration_phone_e164(new.contact_phone);
  if new.identity_name is null then
    select app_private.registration_identity_name(display_name) into new.identity_name
      from public.players where id = new.player_id;
  end if;
  if new.contact_phone_e164 is not null and exists (
    select 1 from public.tournament_player_registrations r
    where r.tournament_id = new.tournament_id and r.contact_phone_e164 = new.contact_phone_e164
      and r.identity_name = new.identity_name and r.id <> new.id
  ) then raise exception 'This player is already registered in this tournament'; end if;
  return new;
end $$;
create trigger prepare_registration_identity
  before insert or update of contact_phone, identity_name on public.tournament_player_registrations
  for each row execute function app_private.prepare_registration_identity();

-- A backed-out player leaves the roster, but the allocation remains as a vacant slot.
create or replace function app_private.clear_removed_player_allocation() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.tournament_player_allocations a
    where a.team_id = old.team_id and a.player_id = old.player_id
      and not exists (select 1 from public.tournament_player_registrations r
        where r.id = a.registration_id and r.status = 'BACKED_OUT');
  return old;
end $$;

create or replace function app_private.guard_allocated_registration_review() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status not in ('APPROVED','BACKED_OUT')
    and exists(select 1 from public.tournament_player_allocations where registration_id = new.id) then
    raise exception 'Remove the team allocation before changing approval or withdrawing'; end if;
  return new;
end $$;

create or replace function app_private.review_tournament_player_registration(p_registration_id uuid, p_status text, p_payment_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare application public.tournament_player_registrations;
begin
  select * into application from public.tournament_player_registrations where id = p_registration_id for update;
  if not found or (select auth.uid()) is null or not app_private.can_manage_cricket_tournament(application.tournament_id) then
    raise exception 'Only the tournament organiser can review registrations';
  end if;
  if p_status is not null then
    if p_status not in ('PENDING','APPROVED','REJECTED') or application.status in ('WITHDRAWN','BACKED_OUT') then raise exception 'This application cannot be reviewed'; end if;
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

-- Unchanged except that a player without an account gets no team account membership.
create or replace function app_private.allocate_tournament_player(p_registration_id uuid, p_team_id uuid, p_captain_label boolean, p_icon_label boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare r public.tournament_player_registrations; old_team uuid; tour uuid; mode text;
begin
  select tournament_id into tour from public.tournament_player_registrations where id = p_registration_id;
  if (select auth.uid()) is null or not app_private.can_manage_cricket_tournament(tour) then
    raise exception 'Only the tournament organiser can allocate players'; end if;
  select entry_mode into mode from public.tournament_registration_settings where tournament_id = tour for update;
  select * into r from public.tournament_player_registrations where id = p_registration_id for update;
  if mode <> 'PLAYER_POOL' or r.status <> 'APPROVED' then raise exception 'Only approved pool players can be allocated'; end if;
  if p_captain_label is null or p_icon_label is null then raise exception 'Choose valid player labels'; end if;
  select team_id into old_team from public.tournament_player_allocations where registration_id = r.id;
  if p_team_id is not null and not exists(select 1 from public.teams where id = p_team_id and tournament_id = tour) then
    raise exception 'Choose a team in this tournament'; end if;
  if old_team is distinct from p_team_id and old_team is not null then
    if exists(select 1 from public.team_players where team_id = old_team and player_id = r.player_id and is_captain) then
      raise exception 'Remove the actual captain role before moving this player'; end if;
    delete from public.team_players where team_id = old_team and player_id = r.player_id;
    delete from public.team_account_members where team_id = old_team and account_id = r.account_id;
  end if;
  if p_team_id is null then return; end if;
  insert into public.tournament_player_allocations(registration_id, tournament_id, player_id, team_id, captain_label, icon_label, assigned_by)
    values(r.id, tour, r.player_id, p_team_id, p_captain_label, p_icon_label, (select auth.uid()))
    on conflict(registration_id) do update set team_id = excluded.team_id, captain_label = excluded.captain_label,
      icon_label = excluded.icon_label, assigned_by = excluded.assigned_by, updated_at = now();
  insert into public.team_players(team_id, player_id, is_captain) values(p_team_id, r.player_id, false) on conflict do nothing;
  if r.account_id is not null then
    insert into public.team_account_members(team_id, account_id, player_id, role, status)
      values(p_team_id, r.account_id, r.player_id, 'PLAYER', 'ACTIVE')
      on conflict(team_id, account_id) do update set status = 'ACTIVE', updated_at = now();
  end if;
end $$;

create function app_private.tournament_team_has_played(p_team_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.matches where p_team_id in (team_a_id, team_b_id)
    and status not in ('SETUP','SCHEDULED'))
$$;

-- Returns a reason code, or null when the player details are valid.
create function app_private.import_player_issue(p_name text, p_role text, p_phone text, p_email text)
returns text language sql immutable set search_path = '' as $$
  select case
    when length(app_private.registration_identity_name(p_name)) not between 2 and 80 then 'INVALID_NAME'
    when coalesce(p_role,'') not in ('BAT','BOWL','AR','WK') then 'INVALID_ROLE'
    when app_private.registration_phone_e164(p_phone) is null then 'INVALID_PHONE'
    when btrim(coalesce(p_email,'')) <> '' and (length(btrim(p_email)) > 254
      or btrim(p_email) !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') then 'INVALID_EMAIL'
  end
$$;
create function app_private.assert_import_player(p_name text, p_role text, p_phone text, p_email text)
returns void language plpgsql immutable set search_path = '' as $$
begin
  case app_private.import_player_issue(p_name, p_role, p_phone, p_email)
    when 'INVALID_NAME' then raise exception 'Enter a name between 2 and 80 characters';
    when 'INVALID_ROLE' then raise exception 'Choose a valid playing role';
    when 'INVALID_PHONE' then raise exception 'Enter a valid phone number';
    when 'INVALID_EMAIL' then raise exception 'Enter a valid email address';
    else null;
  end case;
end $$;

-- Internal: callers check permission, validate details and hold the settings lock.
create function app_private.create_imported_registration(
  p_config public.tournament_registration_settings, p_batch_id uuid, p_name text, p_role text, p_phone text, p_email text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare clean_name text := regexp_replace(btrim(p_name), '\s+', ' ', 'g'); new_player uuid; new_registration uuid;
begin
  insert into public.players(display_name, role, created_by)
    values(clean_name, p_role, (select auth.uid())) returning id into new_player;
  insert into public.tournament_player_registrations(tournament_id, player_id, playing_role, contact_phone, contact_email,
      status, payment_required, payment_status, reviewed_by, reviewed_at, source, import_batch_id)
    values(p_config.tournament_id, new_player, p_role, app_private.registration_phone_e164(p_phone),
      nullif(lower(btrim(coalesce(p_email,''))), ''), 'APPROVED', p_config.fee_required,
      case when p_config.fee_required then 'PENDING' else 'NOT_REQUIRED' end, (select auth.uid()), now(), 'IMPORT', p_batch_id)
    returning id into new_registration;
  insert into public.tournament_registration_events(registration_id, actor_id, kind, next_value)
    values(new_registration, (select auth.uid()), 'IMPORTED', 'APPROVED');
  return new_registration;
end $$;

create function app_private.import_tournament_players(
  p_tournament_id uuid, p_rows jsonb, p_source text, p_template_tournament_id uuid, p_file_name text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  config public.tournament_registration_settings; batch uuid; item record; row_no integer; issue text;
  existing_status text; phone_value text; name_value text; seen text[] := '{}'; skipped jsonb := '[]'; imported integer := 0;
begin
  if (select auth.uid()) is null or not app_private.can_manage_cricket_tournament(p_tournament_id) then
    raise exception 'Only a tournament organiser can import players'; end if;
  if p_source is null or p_source not in ('SIMPLE','TEMPLATE') then raise exception 'Choose a valid import source'; end if;
  if p_source = 'TEMPLATE' and p_template_tournament_id is distinct from p_tournament_id then
    raise exception 'This template belongs to another tournament'; end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'Choose players to import'; end if;
  if jsonb_array_length(p_rows) = 0 then raise exception 'The file has no players to import'; end if;
  if jsonb_array_length(p_rows) > 500 then raise exception 'Import at most 500 players at a time'; end if;
  select * into config from public.tournament_registration_settings where tournament_id = p_tournament_id for update;
  if not found then raise exception 'Registration settings unavailable'; end if;
  if config.entry_mode <> 'PLAYER_POOL' then raise exception 'Player import needs a player pool tournament'; end if;

  insert into public.tournament_player_import_batches(tournament_id, imported_by, source, file_name, submitted_count)
    values(p_tournament_id, (select auth.uid()), p_source, left(coalesce(p_file_name,''), 200), jsonb_array_length(p_rows))
    returning id into batch;
  for item in select value, ordinality from jsonb_array_elements(p_rows) with ordinality loop
    row_no := case when item.value->>'row' ~ '^[0-9]{1,6}$' then (item.value->>'row')::integer else item.ordinality end;
    issue := app_private.import_player_issue(item.value->>'name', item.value->>'role', item.value->>'phone', item.value->>'email');
    if issue is null then
      phone_value := app_private.registration_phone_e164(item.value->>'phone');
      name_value := app_private.registration_identity_name(item.value->>'name');
      if phone_value || '|' || name_value = any(seen) then
        issue := 'DUPLICATE_IN_FILE';
      else
        seen := array_append(seen, phone_value || '|' || name_value);
        select status into existing_status from public.tournament_player_registrations
          where tournament_id = p_tournament_id and contact_phone_e164 = phone_value and identity_name = name_value;
        if found then issue := case when existing_status = 'BACKED_OUT' then 'BACKED_OUT' else 'ALREADY_REGISTERED' end; end if;
      end if;
    end if;
    if issue is not null then
      skipped := skipped || jsonb_build_object('row', row_no, 'reason', issue);
    else
      perform app_private.create_imported_registration(config, batch, item.value->>'name', item.value->>'role', item.value->>'phone', item.value->>'email');
      imported := imported + 1;
    end if;
  end loop;
  update public.tournament_player_import_batches
    set imported_count = imported, skipped_count = jsonb_array_length(skipped) where id = batch;
  return jsonb_build_object('batchId', batch, 'imported', imported, 'skipped', skipped);
end $$;

create function app_private.get_tournament_import_template(p_tournament_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null or not app_private.can_manage_cricket_tournament(p_tournament_id) then
    raise exception 'Only a tournament organiser can download this template'; end if;
  return (select jsonb_build_object(
    'templateVersion', 1,
    'tournament', jsonb_build_object('id', t.id, 'name', t.name, 'format', t.format, 'startDate', t.start_date,
      'endDate', t.end_date, 'venue', t.location, 'settings', jsonb_build_object('overs', t.settings->'overs'),
      'plannedTeamCount', t.planned_team_count, 'playersPerTeam', t.players_per_team, 'organiserName', o.display_name,
      'feeRequired', s.fee_required, 'feeLabel', s.fee_label, 'paymentInstructions', s.payment_instructions),
    'players', coalesce((select jsonb_agg(jsonb_build_object('name', p.display_name, 'role', r.playing_role,
        'phone', coalesce(r.contact_phone_e164, r.contact_phone), 'email', r.contact_email, 'status', r.status)
        order by lower(p.display_name), r.id)
      from public.tournament_player_registrations r join public.players p on p.id = r.player_id
      where r.tournament_id = t.id and r.status in ('PENDING','APPROVED')), '[]'))
  from public.tournaments t join public.profiles o on o.id = t.created_by
    join public.tournament_registration_settings s on s.tournament_id = t.id
  where t.id = p_tournament_id);
end $$;

create function app_private.update_imported_player_registration(p_registration_id uuid, p_name text, p_role text, p_phone text, p_email text)
returns void language plpgsql security definer set search_path = '' as $$
declare r public.tournament_player_registrations; tour uuid;
begin
  select tournament_id into tour from public.tournament_player_registrations where id = p_registration_id;
  if (select auth.uid()) is null or not app_private.can_manage_cricket_tournament(tour) then
    raise exception 'Only the tournament organiser can edit imported players'; end if;
  perform 1 from public.tournament_registration_settings where tournament_id = tour for update;
  select * into r from public.tournament_player_registrations where id = p_registration_id for update;
  if r.source <> 'IMPORT' or r.account_id is not null or r.status <> 'APPROVED' then
    raise exception 'Only unclaimed imported players can be edited'; end if;
  perform app_private.assert_import_player(p_name, p_role, p_phone, p_email);
  update public.tournament_player_registrations set playing_role = p_role,
    contact_phone = app_private.registration_phone_e164(p_phone), contact_email = nullif(lower(btrim(coalesce(p_email,''))), ''),
    identity_name = app_private.registration_identity_name(p_name), updated_at = now() where id = r.id;
  update public.players set display_name = regexp_replace(btrim(p_name), '\s+', ' ', 'g'), role = p_role, updated_at = now()
    where id = r.player_id and profile_id is null;
  insert into public.tournament_registration_events(registration_id, actor_id, kind, next_value)
    values(r.id, (select auth.uid()), 'EDITED', r.status);
end $$;

create function app_private.back_out_tournament_player(p_registration_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare r public.tournament_player_registrations; tour uuid; slot_team uuid;
begin
  select tournament_id into tour from public.tournament_player_registrations where id = p_registration_id;
  if (select auth.uid()) is null or not app_private.can_manage_cricket_tournament(tour) then
    raise exception 'Only the tournament organiser can mark a backout'; end if;
  if length(coalesce(p_reason,'')) > 300 then raise exception 'Keep the reason within 300 characters'; end if;
  perform 1 from public.tournament_registration_settings where tournament_id = tour for update;
  select * into r from public.tournament_player_registrations where id = p_registration_id for update;
  if r.status <> 'APPROVED' then raise exception 'Only approved players can back out'; end if;
  select team_id into slot_team from public.tournament_player_allocations where registration_id = r.id;
  if exists(select 1 from public.team_players where team_id = slot_team and player_id = r.player_id and is_captain) then
    raise exception 'Assign another captain before this player backs out'; end if;
  -- Status first: the roster delete trigger then keeps the allocation as a vacant slot.
  update public.tournament_player_registrations set status = 'BACKED_OUT', backed_out_at = now(),
    backed_out_by = (select auth.uid()), backout_reason = nullif(btrim(coalesce(p_reason,'')), ''), updated_at = now() where id = r.id;
  delete from public.team_players where team_id = slot_team and player_id = r.player_id;
  delete from public.team_account_members where team_id = slot_team and account_id = r.account_id;
  insert into public.tournament_registration_events(registration_id, actor_id, kind, previous_value, next_value)
    values(r.id, (select auth.uid()), 'BACKED_OUT', 'APPROVED', 'BACKED_OUT');
end $$;

-- Internal: puts an approved, allocated player on the roster of their slot.
create function app_private.fill_tournament_slot(p_registration_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare slot public.tournament_player_allocations; account uuid;
begin
  select * into slot from public.tournament_player_allocations where registration_id = p_registration_id;
  if not found then return; end if;
  select account_id into account from public.tournament_player_registrations where id = p_registration_id;
  insert into public.team_players(team_id, player_id, is_captain) values(slot.team_id, slot.player_id, false) on conflict do nothing;
  if account is not null then
    insert into public.team_account_members(team_id, account_id, player_id, role, status)
      values(slot.team_id, account, slot.player_id, 'PLAYER', 'ACTIVE')
      on conflict(team_id, account_id) do update set player_id = excluded.player_id, status = 'ACTIVE', updated_at = now();
  end if;
end $$;

create function app_private.reinstate_tournament_player(p_registration_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare r public.tournament_player_registrations; tour uuid;
begin
  select tournament_id into tour from public.tournament_player_registrations where id = p_registration_id;
  if (select auth.uid()) is null or not app_private.can_manage_cricket_tournament(tour) then
    raise exception 'Only the tournament organiser can reinstate a player'; end if;
  perform 1 from public.tournament_registration_settings where tournament_id = tour for update;
  select * into r from public.tournament_player_registrations where id = p_registration_id for update;
  if r.status <> 'BACKED_OUT' then raise exception 'This player has not backed out'; end if;
  if exists(select 1 from public.tournament_player_registrations where replaces_registration_id = r.id) then
    raise exception 'This player has already been replaced'; end if;
  update public.tournament_player_registrations set status = 'APPROVED', backed_out_at = null, backed_out_by = null,
    backout_reason = null, updated_at = now() where id = r.id;
  perform app_private.fill_tournament_slot(r.id);
  insert into public.tournament_registration_events(registration_id, actor_id, kind, previous_value, next_value)
    values(r.id, (select auth.uid()), 'REINSTATED', 'BACKED_OUT', 'APPROVED');
end $$;

create function app_private.replace_tournament_player(
  p_backed_out_registration_id uuid, p_replacement_registration_id uuid, p_name text, p_role text, p_phone text, p_email text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare config public.tournament_registration_settings; tour uuid; slot public.tournament_player_allocations;
  incoming public.tournament_player_registrations; incoming_id uuid := p_replacement_registration_id;
begin
  select tournament_id into tour from public.tournament_player_registrations where id = p_backed_out_registration_id;
  if (select auth.uid()) is null or not app_private.can_manage_cricket_tournament(tour) then
    raise exception 'Only the tournament organiser can replace a player'; end if;
  select * into config from public.tournament_registration_settings where tournament_id = tour for update;
  perform 1 from public.tournament_player_registrations
    where id = p_backed_out_registration_id and status = 'BACKED_OUT' for update;
  if not found then raise exception 'Only a backed-out player can be replaced'; end if;
  if exists(select 1 from public.tournament_player_registrations where replaces_registration_id = p_backed_out_registration_id) then
    raise exception 'This player has already been replaced'; end if;
  select * into slot from public.tournament_player_allocations where registration_id = p_backed_out_registration_id for update;
  if not found then raise exception 'This player did not hold a team place'; end if;
  if app_private.tournament_team_has_played(slot.team_id) then
    raise exception 'Replacements close once the team starts its first match'; end if;

  if incoming_id is null then
    perform app_private.assert_import_player(p_name, p_role, p_phone, p_email);
    incoming_id := app_private.create_imported_registration(config, null, p_name, p_role, p_phone, p_email);
  end if;
  select * into incoming from public.tournament_player_registrations where id = incoming_id for update;
  if not found or incoming.tournament_id <> tour or incoming.status <> 'APPROVED' or incoming.replaces_registration_id is not null
    or exists(select 1 from public.tournament_player_allocations where registration_id = incoming.id) then
    raise exception 'Choose an approved pool player without a team'; end if;

  update public.tournament_player_registrations set replaces_registration_id = p_backed_out_registration_id, updated_at = now()
    where id = incoming.id;
  delete from public.tournament_player_allocations where registration_id = p_backed_out_registration_id;
  -- Captain and icon labels belong to the person, so the replacement starts without them.
  insert into public.tournament_player_allocations(registration_id, tournament_id, player_id, team_id, assigned_by)
    values(incoming.id, tour, incoming.player_id, slot.team_id, (select auth.uid()));
  perform app_private.fill_tournament_slot(incoming.id);
  insert into public.tournament_registration_events(registration_id, actor_id, kind, previous_value, next_value) values
    (p_backed_out_registration_id, (select auth.uid()), 'REPLACED', null, incoming.id::text),
    (incoming.id, (select auth.uid()), 'REPLACED', p_backed_out_registration_id::text, incoming.id::text);
  return incoming.id;
end $$;

-- Only the OTP-verified login phone counts, never the self-entered contact phone.
create function app_private.my_verified_phone()
returns text language sql stable security definer set search_path = '' as $$
  select app_private.registration_phone_e164('+' || ltrim(u.phone, '+')) from auth.users u
  where u.id = (select auth.uid()) and u.phone_confirmed_at is not null and nullif(u.phone, '') is not null
$$;

create function app_private.list_my_claimable_registrations()
returns table(registration_id uuid, tournament_id uuid, tournament_name text, start_date date, player_name text, playing_role text)
language sql stable security definer set search_path = '' as $$
  select r.id, t.id, t.name, t.start_date, p.display_name, r.playing_role
  from public.tournament_player_registrations r
    join public.tournaments t on t.id = r.tournament_id join public.players p on p.id = r.player_id
  where r.account_id is null and r.status = 'APPROVED' and r.contact_phone_e164 = app_private.my_verified_phone()
    and not exists(select 1 from public.tournament_player_registrations mine
      where mine.tournament_id = r.tournament_id and mine.account_id = (select auth.uid()))
  order by t.start_date, lower(p.display_name), r.id
$$;

create function app_private.claim_imported_registration(p_registration_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare actor uuid := (select auth.uid()); verified text := app_private.my_verified_phone(); tour uuid; own_player uuid;
  r public.tournament_player_registrations; slot_team uuid; roster public.team_players;
begin
  if actor is null then raise exception 'Sign in to claim this registration'; end if;
  if verified is null then raise exception 'Verify your phone number to claim this registration'; end if;
  if not exists(select 1 from public.profiles where id = actor) then raise exception 'Complete your profile before claiming'; end if;
  select tournament_id into tour from public.tournament_player_registrations where id = p_registration_id;
  perform 1 from public.tournament_registration_settings where tournament_id = tour for update;
  select * into r from public.tournament_player_registrations where id = p_registration_id for update;
  if not found or r.account_id is not null or r.status <> 'APPROVED' or r.contact_phone_e164 is distinct from verified then
    raise exception 'This registration cannot be claimed'; end if;
  if exists(select 1 from public.tournament_player_registrations where tournament_id = tour and account_id = actor) then
    raise exception 'You are already registered in this tournament'; end if;

  select team_id into slot_team from public.tournament_player_allocations where registration_id = r.id;
  select id into own_player from public.players where profile_id = actor;
  if own_player is null then
    update public.players set profile_id = actor, updated_at = now() where id = r.player_id and profile_id is null;
    if not found then raise exception 'This registration cannot be claimed'; end if;
    own_player := r.player_id;
    update public.tournament_player_registrations set account_id = actor, claimed_at = now(), updated_at = now() where id = r.id;
  else
    -- One player per account: move the registration to the claimant's own player.
    if slot_team is not null and app_private.tournament_team_has_played(slot_team) then
      raise exception 'This player''s team has already played. Ask the organiser for help claiming it'; end if;
    if exists(select 1 from public.team_players tp join public.teams t on t.id = tp.team_id
      where t.tournament_id = tour and tp.player_id = own_player) then
      raise exception 'You are already in a team in this tournament'; end if;
    update public.tournament_player_registrations set account_id = actor, player_id = own_player,
      claimed_at = now(), updated_at = now() where id = r.id;
    -- Repoint the allocation first so the roster delete trigger leaves it alone.
    update public.tournament_player_allocations set player_id = own_player, updated_at = now() where registration_id = r.id;
    delete from public.team_players where team_id = slot_team and player_id = r.player_id returning * into roster;
    if roster.team_id is not null then
      insert into public.team_players(team_id, player_id, jersey_no, is_captain, is_keeper)
        values(roster.team_id, own_player, roster.jersey_no, roster.is_captain, roster.is_keeper);
    end if;
  end if;
  perform app_private.fill_tournament_slot(r.id);
  insert into public.tournament_registration_events(registration_id, actor_id, kind, next_value)
    values(r.id, actor, 'CLAIMED', r.status);
  return r.id;
end $$;

create function public.import_tournament_players(p_tournament_id uuid, p_rows jsonb, p_source text, p_template_tournament_id uuid default null, p_file_name text default '')
returns jsonb language sql security invoker set search_path = '' as $$
  select app_private.import_tournament_players(p_tournament_id, p_rows, p_source, p_template_tournament_id, p_file_name) $$;
create function public.get_tournament_import_template(p_tournament_id uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select app_private.get_tournament_import_template(p_tournament_id) $$;
create function public.update_imported_player_registration(p_registration_id uuid, p_name text, p_role text, p_phone text, p_email text default null)
returns void language sql security invoker set search_path = '' as $$
  select app_private.update_imported_player_registration(p_registration_id, p_name, p_role, p_phone, p_email) $$;
create function public.back_out_tournament_player(p_registration_id uuid, p_reason text default null)
returns void language sql security invoker set search_path = '' as $$
  select app_private.back_out_tournament_player(p_registration_id, p_reason) $$;
create function public.reinstate_tournament_player(p_registration_id uuid)
returns void language sql security invoker set search_path = '' as $$
  select app_private.reinstate_tournament_player(p_registration_id) $$;
create function public.replace_tournament_player(p_backed_out_registration_id uuid, p_replacement_registration_id uuid default null,
  p_name text default null, p_role text default null, p_phone text default null, p_email text default null)
returns uuid language sql security invoker set search_path = '' as $$
  select app_private.replace_tournament_player(p_backed_out_registration_id, p_replacement_registration_id, p_name, p_role, p_phone, p_email) $$;
create function public.list_my_claimable_registrations()
returns table(registration_id uuid, tournament_id uuid, tournament_name text, start_date date, player_name text, playing_role text)
language sql stable security invoker set search_path = '' as $$
  select * from app_private.list_my_claimable_registrations() $$;
create function public.claim_imported_registration(p_registration_id uuid)
returns uuid language sql security invoker set search_path = '' as $$
  select app_private.claim_imported_registration(p_registration_id) $$;

-- The app hides the import screen until this is switched on.
insert into public.sport_feature_flags(feature_key, enabled, rollout_percentage)
values ('tournament_excel_import', false, 0);

revoke all on function app_private.registration_phone_e164(text), app_private.registration_identity_name(text),
  app_private.prepare_registration_identity(), app_private.tournament_team_has_played(uuid),
  app_private.import_player_issue(text,text,text,text), app_private.assert_import_player(text,text,text,text),
  app_private.create_imported_registration(public.tournament_registration_settings,uuid,text,text,text,text),
  app_private.fill_tournament_slot(uuid), app_private.my_verified_phone() from public, anon, authenticated;
revoke all on function
  app_private.import_tournament_players(uuid,jsonb,text,uuid,text), public.import_tournament_players(uuid,jsonb,text,uuid,text),
  app_private.get_tournament_import_template(uuid), public.get_tournament_import_template(uuid),
  app_private.update_imported_player_registration(uuid,text,text,text,text), public.update_imported_player_registration(uuid,text,text,text,text),
  app_private.back_out_tournament_player(uuid,text), public.back_out_tournament_player(uuid,text),
  app_private.reinstate_tournament_player(uuid), public.reinstate_tournament_player(uuid),
  app_private.replace_tournament_player(uuid,uuid,text,text,text,text), public.replace_tournament_player(uuid,uuid,text,text,text,text),
  app_private.list_my_claimable_registrations(), public.list_my_claimable_registrations(),
  app_private.claim_imported_registration(uuid), public.claim_imported_registration(uuid) from public, anon;
grant execute on function
  app_private.import_tournament_players(uuid,jsonb,text,uuid,text), public.import_tournament_players(uuid,jsonb,text,uuid,text),
  app_private.get_tournament_import_template(uuid), public.get_tournament_import_template(uuid),
  app_private.update_imported_player_registration(uuid,text,text,text,text), public.update_imported_player_registration(uuid,text,text,text,text),
  app_private.back_out_tournament_player(uuid,text), public.back_out_tournament_player(uuid,text),
  app_private.reinstate_tournament_player(uuid), public.reinstate_tournament_player(uuid),
  app_private.replace_tournament_player(uuid,uuid,text,text,text,text), public.replace_tournament_player(uuid,uuid,text,text,text,text),
  app_private.list_my_claimable_registrations(), public.list_my_claimable_registrations(),
  app_private.claim_imported_registration(uuid), public.claim_imported_registration(uuid) to authenticated;
notify pgrst, 'reload schema';
