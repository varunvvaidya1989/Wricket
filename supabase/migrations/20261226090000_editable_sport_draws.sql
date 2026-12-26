-- Draws an organiser can generate, rearrange and confirm.
--
-- A draft holds only its layout: groups of entrants, or the ordered lines of a
-- knockout bracket. Confirming it creates the fixtures. Later knockout rounds
-- live in sport_draw_matches until both entrants are known, because a fixture
-- always has two entrants; the fixture is created when the second one arrives.

create table public.sport_draws (
  id uuid primary key default gen_random_uuid(),
  competition_id uuid not null references public.sport_competitions(id) on delete cascade,
  division_key text not null check (length(trim(division_key)) between 1 and 40),
  format text not null check (format in ('ROUND_ROBIN', 'KNOCKOUT')),
  status text not null default 'DRAFT' check (status in ('DRAFT', 'CONFIRMED')),
  -- [[entry id or null, ...], ...]: one list per group, or one list of bracket lines.
  layout jsonb not null check (jsonb_typeof(layout) = 'array'),
  seeds uuid[] not null default '{}',
  legs integer not null default 1 check (legs in (1, 2)),
  -- The matches inside every team tie. Null for leagues.
  tie_matches jsonb check (tie_matches is null or jsonb_typeof(tie_matches) = 'array'),
  version integer not null default 1 check (version > 0),
  created_by uuid not null references public.profiles(id) on delete restrict,
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (competition_id, division_key, format)
);

create table public.sport_draw_matches (
  id uuid primary key default gen_random_uuid(),
  draw_id uuid not null references public.sport_draws(id) on delete cascade,
  competition_id uuid not null references public.sport_competitions(id) on delete cascade,
  group_number integer not null check (group_number > 0),
  round integer not null check (round > 0),
  position integer not null check (position >= 0),
  entrant_a_id uuid references public.sport_competition_entries(id) on delete cascade,
  entrant_b_id uuid references public.sport_competition_entries(id) on delete cascade,
  winner_entry_id uuid references public.sport_competition_entries(id) on delete cascade,
  fixture_id uuid unique references public.sport_fixtures(id) on delete set null,
  -- Plans for a match whose entrants are not known yet.
  venue_id uuid references public.sport_competition_venues(id) on delete set null,
  court text,
  scheduled_at timestamptz,
  duration_minutes integer check (duration_minutes between 5 and 1440),
  unique (draw_id, group_number, round, position)
);
create index sport_draw_matches_competition_idx on public.sport_draw_matches(competition_id);

alter table public.sport_competition_standings add column group_number integer;

alter table public.sport_draws enable row level security;
alter table public.sport_draw_matches enable row level security;
-- Drafts are for organisers only.
create policy sport_draws_read on public.sport_draws for select to authenticated using (
  (status = 'CONFIRMED' and (select app_private.can_read_sport_competition(competition_id)))
  or (select app_private.can_manage_sport_competition(competition_id))
);
create policy sport_draw_matches_read on public.sport_draw_matches for select to authenticated
  using ((select app_private.can_read_sport_competition(competition_id)));
revoke all on public.sport_draws, public.sport_draw_matches from public, anon, authenticated;
grant select on public.sport_draws, public.sport_draw_matches to authenticated;

-- ---------------------------------------------------------------------------
-- Standings: one table per division and group; knockouts award no points
-- ---------------------------------------------------------------------------

create or replace function app_private.is_sport_knockout_fixture(p_fixture_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.sport_draw_matches draw_match
    join public.sport_draws draw on draw.id = draw_match.draw_id
    where draw_match.fixture_id = p_fixture_id and draw.format = 'KNOCKOUT'
  )
$$;

CREATE OR REPLACE FUNCTION app_private.write_sport_competition_standings(p_competition_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare rule public.sport_competition_points_rules%rowtype;
declare standings_count integer;
begin
  -- Two matches can finish at the same moment; rebuild one at a time.
  perform pg_advisory_xact_lock(hashtextextended('sport-results:' || p_competition_id::text, 0));
  select * into rule from public.sport_competition_points_rules where competition_id = p_competition_id;
  if not found then raise exception 'Competition points rules were not found'; end if;

  delete from public.sport_competition_standings where competition_id = p_competition_id;
  insert into public.sport_competition_standings(competition_id, entry_id, points_rule_version, group_number)
  select p_competition_id, entry.id, rule.version, (
    select min(draw_match.group_number) from public.sport_draw_matches draw_match
    join public.sport_draws draw on draw.id = draw_match.draw_id
    where draw.competition_id = p_competition_id and draw.format = 'ROUND_ROBIN' and draw.status = 'CONFIRMED'
      and entry.id in (draw_match.entrant_a_id, draw_match.entrant_b_id)
  )
  from public.sport_competition_entries entry
  where entry.competition_id = p_competition_id and entry.status = 'APPROVED';

  -- A clinched tie is decided even while its remaining rubbers are unplayed.
  with outcomes as (
    select fixture.entrant_a_id, fixture.entrant_b_id, result.winner_entry_id, result.outcome
    from public.sport_fixtures fixture
    join public.sport_fixture_results result on result.fixture_id = fixture.id
    where fixture.competition_id = p_competition_id and fixture.status <> 'CANCELLED'
      and not app_private.is_sport_knockout_fixture(fixture.id)
    union all
    select fixture.entrant_a_id, fixture.entrant_b_id, state.winner_entry_id, coalesce(state.outcome, 'SCORED')
    from public.sport_fixtures fixture
    join public.sport_team_tie_states state on state.fixture_id = fixture.id
    where fixture.competition_id = p_competition_id and fixture.status <> 'CANCELLED'
      and not app_private.is_sport_knockout_fixture(fixture.id)
      and state.status in ('CLINCHED', 'COMPLETED')
  ), totals as (
    select side.entry_id, count(*) played,
      count(*) filter (where side.entry_id = winner_entry_id) won,
      count(*) filter (where side.entry_id = winner_entry_id and outcome = 'WALKOVER') walkovers,
      count(*) filter (where winner_entry_id is null) drawn,
      count(*) filter (where winner_entry_id is not null and side.entry_id <> winner_entry_id) lost
    from outcomes cross join lateral (values (entrant_a_id), (entrant_b_id)) side(entry_id)
    group by side.entry_id
  )
  update public.sport_competition_standings standing set
    played = totals.played, won = totals.won, drawn = totals.drawn, lost = totals.lost,
    points = (totals.won - totals.walkovers) * rule.win_points + totals.walkovers * rule.walkover_points
      + totals.drawn * rule.draw_points + totals.lost * rule.loss_points
  from totals
  where standing.competition_id = p_competition_id and standing.entry_id = totals.entry_id;

  with rubbers as (
    select side.entry_id,
      count(*) filter (where result.winner_entry_id = side.entry_id) won,
      count(*) filter (where result.winner_entry_id <> side.entry_id) lost
    from public.sport_fixture_match_results result
    join public.sport_fixtures fixture on fixture.id = result.fixture_id
    cross join lateral (values (fixture.entrant_a_id), (fixture.entrant_b_id)) side(entry_id)
    where result.competition_id = p_competition_id and result.status = 'COMPLETED'
      and fixture.status <> 'CANCELLED' and not app_private.is_sport_knockout_fixture(fixture.id)
    group by side.entry_id
  )
  update public.sport_competition_standings standing set
    rubbers_won = rubbers.won, rubbers_lost = rubbers.lost
  from rubbers
  where standing.competition_id = p_competition_id and standing.entry_id = rubbers.entry_id;

  -- Entrants that cannot be separated share a rank.
  -- Each division, and each group in it, is its own table.
  with ranked as (
    select standing.entry_id, rank() over (
      partition by entry.division_key, standing.group_number
      order by standing.points desc, standing.won desc, (standing.rubbers_won - standing.rubbers_lost) desc
    )::integer place
    from public.sport_competition_standings standing
    join public.sport_competition_entries entry on entry.id = standing.entry_id
    where standing.competition_id = p_competition_id
  )
  update public.sport_competition_standings standing set rank = ranked.place, computed_at = now()
  from ranked
  where standing.competition_id = p_competition_id and standing.entry_id = ranked.entry_id;

  select count(*) into standings_count from public.sport_competition_standings where competition_id = p_competition_id;
  return jsonb_build_object('competition_id', p_competition_id, 'points_rule_version', rule.version,
    'standings_count', standings_count);
end;
$function$;

-- ---------------------------------------------------------------------------
-- Drafts
-- ---------------------------------------------------------------------------

create or replace function app_private.validate_sport_draw_layout(
  p_competition_id uuid, p_division_key text, p_format text, p_layout jsonb, p_legs integer
)
returns void language plpgsql stable security definer set search_path = public
as $$
declare line_count integer;
declare match_count integer;
begin
  if p_format is null or p_format not in ('ROUND_ROBIN', 'KNOCKOUT') then raise exception 'Choose a round robin or a knockout'; end if;
  if p_layout is null or jsonb_typeof(p_layout) <> 'array' or jsonb_array_length(p_layout) not between 1 and 64
    or exists (select 1 from jsonb_array_elements(p_layout) line where jsonb_typeof(line.value) <> 'array') then
    raise exception 'This draw layout is not valid';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_layout) line, jsonb_array_elements(line.value) item
    where jsonb_typeof(item.value) not in ('string', 'null')
  ) then raise exception 'This draw layout is not valid'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_layout) line, jsonb_array_elements_text(line.value) item(entry_id)
    where item.entry_id is not null and not exists (
      select 1 from public.sport_competition_entries entry
      where entry.id::text = item.entry_id and entry.competition_id = p_competition_id
        and entry.division_key = p_division_key and entry.status = 'APPROVED'
    )
  ) then raise exception 'Every entrant in a draw must be approved in this division'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_layout) line, jsonb_array_elements_text(line.value) item(entry_id)
    where item.entry_id is not null group by item.entry_id having count(*) > 1
  ) then raise exception 'An entrant can appear only once in a draw'; end if;

  if p_format = 'KNOCKOUT' then
    line_count := jsonb_array_length(p_layout->0);
    if jsonb_array_length(p_layout) <> 1 or p_legs <> 1 or line_count not in (2, 4, 8, 16, 32, 64, 128, 256) then
      raise exception 'A knockout bracket needs 2, 4, 8, 16, 32, 64, 128 or 256 lines';
    end if;
    if exists (
      select 1 from jsonb_array_elements_text(p_layout->0) with ordinality item(entry_id, line)
      group by (item.line - 1) / 2 having count(item.entry_id) = 0
    ) or (line_count = 2 and p_layout->0 @> '[null]') then
      raise exception 'Every first-round match needs at least one entrant';
    end if;
  else
    if p_legs is null or p_legs not in (1, 2) then raise exception 'Entrants meet once or twice'; end if;
    if exists (select 1 from jsonb_array_elements(p_layout) line where jsonb_array_length(line.value) < 2 or line.value @> '[null]') then
      raise exception 'Every group needs at least two entrants';
    end if;
    select sum(jsonb_array_length(line.value) * (jsonb_array_length(line.value) - 1) / 2) * p_legs into match_count
    from jsonb_array_elements(p_layout) line;
    if match_count > 500 then raise exception 'This draw has % matches. The limit is 500: use more groups', match_count; end if;
  end if;
end;
$$;

create or replace function app_private.save_sport_draw(
  p_competition_id uuid, p_division_key text, p_format text, p_layout jsonb, p_seeds uuid[],
  p_legs integer, p_tie_matches jsonb, p_expected_version integer
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare selected public.sport_competitions%rowtype;
declare draw public.sport_draws%rowtype;
declare division text := upper(trim(coalesce(p_division_key, '')));
begin
  selected := app_private.require_managed_competition(p_competition_id);
  if selected.lifecycle not in ('DRAFT', 'REGISTRATION_OPEN', 'REGISTRATION_LOCKED', 'PUBLISHED', 'LIVE') then
    raise exception 'Draws cannot be changed in the current lifecycle';
  end if;
  perform app_private.validate_sport_draw_layout(selected.id, division, p_format, p_layout, p_legs);
  select * into draw from public.sport_draws
  where competition_id = selected.id and division_key = division and format = p_format for update;
  if draw.status = 'CONFIRMED' then raise exception 'This draw is confirmed. Take it back to a draft before editing'; end if;
  if coalesce(draw.version, 0) <> coalesce(p_expected_version, 0) then
    raise exception 'Another organiser changed this draw; reload before saving';
  end if;
  if draw.id is null then
    insert into public.sport_draws(competition_id, division_key, format, layout, seeds, legs, tie_matches, created_by)
    values (selected.id, division, p_format, p_layout, coalesce(p_seeds, '{}'), p_legs,
      case when selected.kind = 'TOURNAMENT' then p_tie_matches end, (select auth.uid()))
    on conflict (competition_id, division_key, format) do nothing
    returning * into draw;
    if draw.id is null then raise exception 'Another organiser changed this draw; reload before saving'; end if;
  else
    update public.sport_draws set layout = p_layout, seeds = coalesce(p_seeds, '{}'), legs = p_legs,
      tie_matches = case when selected.kind = 'TOURNAMENT' then p_tie_matches end,
      version = version + 1, updated_at = now()
    where id = draw.id returning * into draw;
  end if;
  return jsonb_build_object('draw_id', draw.id, 'version', draw.version);
end;
$$;

create or replace function app_private.delete_sport_draw(p_draw_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
declare draw public.sport_draws%rowtype;
declare selected public.sport_competitions%rowtype;
begin
  select * into draw from public.sport_draws where id = p_draw_id for update;
  if not found then raise exception 'Draw was not found'; end if;
  selected := app_private.require_managed_competition(draw.competition_id);
  if draw.status <> 'DRAFT' then raise exception 'This draw is confirmed. Take it back to a draft before deleting'; end if;
  delete from public.sport_draws where id = draw.id;
  perform app_private.write_sport_audit(selected.sport_id, 'COMPETITION', selected.id, 'DRAW_DELETED',
    jsonb_build_object('division_key', draw.division_key, 'format', draw.format));
end;
$$;

-- ---------------------------------------------------------------------------
-- Matches and progression
-- ---------------------------------------------------------------------------

-- Creates fixtures for every match of a draw that has two entrants and no fixture.
create or replace function app_private.create_sport_draw_fixtures(p_draw_id uuid)
returns integer language plpgsql security definer set search_path = public
as $$
declare draw public.sport_draws%rowtype;
declare first_order integer;
declare created_count integer;
declare created_id uuid;
begin
  select * into draw from public.sport_draws where id = p_draw_id;
  -- The competition row serialises every change to the schedule.
  perform 1 from public.sport_competitions where id = draw.competition_id for update;
  select coalesce(max(display_order), -1) + 1 into first_order
  from public.sport_fixtures where competition_id = draw.competition_id;

  insert into public.sport_fixtures(
    competition_id, division_key, entrant_a_id, entrant_b_id, venue_id, court, scheduled_at,
    duration_minutes, display_order, idempotency_key, created_by
  )
  select draw.competition_id, draw.division_key, entrant_a_id, entrant_b_id, venue_id, court, scheduled_at,
    duration_minutes, first_order + (row_number() over (order by round, position, group_number) - 1)::integer,
    'draw-match-' || id::text, coalesce((select auth.uid()), draw.created_by)
  from public.sport_draw_matches
  where draw_id = draw.id and fixture_id is null and winner_entry_id is null
    and entrant_a_id is not null and entrant_b_id is not null;
  get diagnostics created_count = row_count;
  if created_count = 0 then return 0; end if;

  for created_id in
    update public.sport_draw_matches draw_match set fixture_id = fixture.id
    from public.sport_fixtures fixture
    where draw_match.draw_id = draw.id and draw_match.fixture_id is null
      and fixture.competition_id = draw.competition_id
      and fixture.idempotency_key = 'draw-match-' || draw_match.id::text
    returning fixture.id
  loop
    if draw.tie_matches is not null then
      perform app_private.write_sport_team_tie_matches(created_id, draw.tie_matches);
    end if;
  end loop;
  update public.sport_competitions set schedule_version = schedule_version + 1, updated_at = now()
  where id = draw.competition_id;
  return created_count;
end;
$$;

-- Play has begun once a point, an outcome or a walkover is recorded. Locked
-- lineups or an opened, empty scoresheet do not count.
create or replace function app_private.sport_fixture_has_play(p_fixture_id uuid)
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.sport_scoring_matches where fixture_id = p_fixture_id and (current_sequence > 0 or status <> 'SCHEDULED'))
    or exists (select 1 from public.sport_fixture_results where fixture_id = p_fixture_id)
    or exists (select 1 from public.sport_fixture_match_results where fixture_id = p_fixture_id and status = 'COMPLETED')
    or exists (select 1 from public.sport_team_tie_states where fixture_id = p_fixture_id and status in ('CLINCHED', 'COMPLETED'))
$$;

-- Records who won a knockout match (null: undecided again) and updates the next
-- round. A next-round fixture nobody has played is replaced and keeps its plan.
create or replace function app_private.set_sport_draw_match_winner(p_draw_match_id uuid, p_winner_entry_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
declare current_match public.sport_draw_matches%rowtype;
declare next_match public.sport_draw_matches%rowtype;
declare stale_fixture uuid;
begin
  select * into current_match from public.sport_draw_matches where id = p_draw_match_id for update;
  if not found or current_match.winner_entry_id is not distinct from p_winner_entry_id then return; end if;
  update public.sport_draw_matches set winner_entry_id = p_winner_entry_id where id = current_match.id;

  select * into next_match from public.sport_draw_matches
  where draw_id = current_match.draw_id and group_number = current_match.group_number
    and round = current_match.round + 1 and position = current_match.position / 2 for update;
  if not found then return; end if;

  stale_fixture := next_match.fixture_id;
  if stale_fixture is not null then
    if app_private.sport_fixture_has_play(stale_fixture) then
      raise exception 'The next round has already started with this winner. Clear that match first';
    end if;
    update public.sport_draw_matches draw_match set fixture_id = null, venue_id = fixture.venue_id,
      court = fixture.court, scheduled_at = fixture.scheduled_at, duration_minutes = fixture.duration_minutes
    from public.sport_fixtures fixture
    where draw_match.id = next_match.id and fixture.id = stale_fixture;
    delete from public.sport_fixtures where id = stale_fixture;
  end if;
  update public.sport_draw_matches set
    entrant_a_id = case when current_match.position % 2 = 0 then p_winner_entry_id else entrant_a_id end,
    entrant_b_id = case when current_match.position % 2 = 1 then p_winner_entry_id else entrant_b_id end
  where id = next_match.id;
  if stale_fixture is not null then
    update public.sport_competitions set schedule_version = schedule_version + 1, updated_at = now()
    where id = current_match.competition_id;
  end if;
  perform app_private.create_sport_draw_fixtures(current_match.draw_id);
end;
$$;

create or replace function app_private.advance_sport_draw_after_result()
returns trigger language plpgsql security definer set search_path = public
as $$
declare fixture_id_value uuid := case when tg_op = 'DELETE' then old.fixture_id else new.fixture_id end;
declare draw_match_id_value uuid;
declare winner uuid;
begin
  -- Nothing to do when the fixture or its competition is itself being deleted.
  if not exists (
    select 1 from public.sport_fixtures fixture
    join public.sport_competitions competition on competition.id = fixture.competition_id
    where fixture.id = fixture_id_value
  ) then return null; end if;
  select draw_match.id into draw_match_id_value from public.sport_draw_matches draw_match
  join public.sport_draws draw on draw.id = draw_match.draw_id
  where draw_match.fixture_id = fixture_id_value and draw.format = 'KNOCKOUT';
  if draw_match_id_value is null then return null; end if;
  winner := coalesce(
    (select winner_entry_id from public.sport_fixture_results where fixture_id = fixture_id_value),
    (select winner_entry_id from public.sport_team_tie_states
      where fixture_id = fixture_id_value and status in ('CLINCHED', 'COMPLETED'))
  );
  perform app_private.set_sport_draw_match_winner(draw_match_id_value, winner);
  return null;
end;
$$;

create trigger sport_fixture_result_advance_draw
after insert or delete or update of winner_entry_id on public.sport_fixture_results
for each row execute function app_private.advance_sport_draw_after_result();
create trigger sport_team_tie_state_advance_draw
after insert or delete or update of winner_entry_id, status on public.sport_team_tie_states
for each row execute function app_private.advance_sport_draw_after_result();

create or replace function app_private.confirm_sport_draw(p_draw_id uuid, p_expected_version integer)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare draw public.sport_draws%rowtype;
declare selected public.sport_competitions%rowtype;
declare round_count integer;
declare bye record;
declare created_count integer;
begin
  select * into draw from public.sport_draws where id = p_draw_id for update;
  if not found then raise exception 'Draw was not found'; end if;
  selected := app_private.require_managed_competition(draw.competition_id);
  select * into selected from public.sport_competitions where id = selected.id for update;
  if selected.lifecycle = 'REGISTRATION_OPEN' then raise exception 'Lock registration before confirming a draw'; end if;
  if selected.lifecycle not in ('DRAFT', 'REGISTRATION_LOCKED', 'PUBLISHED', 'LIVE') then
    raise exception 'Draws cannot be confirmed in the current lifecycle';
  end if;
  if draw.status = 'CONFIRMED' then raise exception 'This draw is already confirmed'; end if;
  if draw.version <> p_expected_version then raise exception 'Another organiser changed this draw; reload before confirming'; end if;
  -- Entries may have changed since the draft was saved.
  perform app_private.validate_sport_draw_layout(selected.id, draw.division_key, draw.format, draw.layout, draw.legs);
  if selected.kind = 'TOURNAMENT' then
    if coalesce(jsonb_array_length(draw.tie_matches), 0) < 1 then raise exception 'Choose the matches played in each team tie'; end if;
    if draw.format = 'KNOCKOUT' and jsonb_array_length(draw.tie_matches) % 2 = 0 then
      raise exception 'A knockout tie needs an odd number of matches so that one side wins';
    end if;
  end if;

  if draw.format = 'KNOCKOUT' then
    round_count := round(log(2, jsonb_array_length(draw.layout->0)))::integer;
    insert into public.sport_draw_matches(draw_id, competition_id, group_number, round, position, entrant_a_id, entrant_b_id)
    select draw.id, draw.competition_id, 1, stage.round, spot.position,
      case when stage.round = 1 then (draw.layout->0->>(spot.position * 2))::uuid end,
      case when stage.round = 1 then (draw.layout->0->>(spot.position * 2 + 1))::uuid end
    from generate_series(1, round_count) stage(round)
    cross join lateral generate_series(0, (2 ^ (round_count - stage.round))::integer - 1) spot(position);
  else
    -- Circle method: one entrant stays put, the rest rotate; an odd group rests one entrant a round.
    insert into public.sport_draw_matches(draw_id, competition_id, group_number, round, position, entrant_a_id, entrant_b_id)
    select draw.id, draw.competition_id, pairing.group_number, pairing.round, pairing.position,
      case when pairing.leg = 1 then pairing.first_id else pairing.second_id end,
      case when pairing.leg = 1 then pairing.second_id else pairing.first_id end
    from (
      select team_group.group_number, leg.leg, (leg.leg - 1) * (team_group.size - 1) + turn.turn + 1 as round, pair.pair as position,
        (team_group.entries->>((turn.turn + pair.pair) % (team_group.size - 1)))::uuid as first_id,
        (team_group.entries->>(case when pair.pair = 0 then team_group.size - 1
          else (turn.turn - pair.pair + team_group.size - 1) % (team_group.size - 1) end))::uuid as second_id
      from (
        select line.ordinality::integer as group_number, line.value as entries,
          jsonb_array_length(line.value) + jsonb_array_length(line.value) % 2 as size
        from jsonb_array_elements(draw.layout) with ordinality line(value, ordinality)
      ) team_group
      cross join generate_series(1, draw.legs) leg(leg)
      cross join lateral generate_series(0, team_group.size - 2) turn(turn)
      cross join lateral generate_series(0, team_group.size / 2 - 1) pair(pair)
    ) pairing
    where pairing.first_id is not null and pairing.second_id is not null;
  end if;

  created_count := app_private.create_sport_draw_fixtures(draw.id);
  if draw.format = 'KNOCKOUT' then
    for bye in select id, coalesce(entrant_a_id, entrant_b_id) as entry_id from public.sport_draw_matches
      where draw_id = draw.id and round = 1 and (entrant_a_id is null or entrant_b_id is null) order by position
    loop
      perform app_private.set_sport_draw_match_winner(bye.id, bye.entry_id);
    end loop;
  end if;
  update public.sport_draws set status = 'CONFIRMED', confirmed_at = now(), version = version + 1, updated_at = now()
  where id = draw.id;
  perform app_private.refresh_sport_competition_results(selected.id);
  perform app_private.write_sport_audit(selected.sport_id, 'COMPETITION', selected.id, 'DRAW_CONFIRMED',
    jsonb_build_object('draw_id', draw.id, 'division_key', draw.division_key, 'format', draw.format, 'layout', draw.layout));
  return jsonb_build_object('draw_id', draw.id, 'fixtures', created_count);
end;
$$;

-- Takes a confirmed draw back to a draft, removing its fixtures. Only before play.
create or replace function app_private.reopen_sport_draw(p_draw_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
declare draw public.sport_draws%rowtype;
declare selected public.sport_competitions%rowtype;
begin
  select * into draw from public.sport_draws where id = p_draw_id;
  if not found then raise exception 'Draw was not found'; end if;
  selected := app_private.require_managed_competition(draw.competition_id);
  -- Same lock order as scoring: matches being scored, fixtures, then the draw.
  perform 1 from public.sport_scoring_matches where fixture_id in (
    select fixture_id from public.sport_draw_matches where draw_id = draw.id) order by id for update;
  perform 1 from public.sport_fixtures where id in (
    select fixture_id from public.sport_draw_matches where draw_id = draw.id) order by id for update;
  select * into draw from public.sport_draws where id = p_draw_id for update;
  if draw.status <> 'CONFIRMED' then raise exception 'This draw is already a draft'; end if;
  if selected.lifecycle not in ('DRAFT', 'REGISTRATION_OPEN', 'REGISTRATION_LOCKED', 'PUBLISHED', 'LIVE') then
    raise exception 'Draws cannot be changed in the current lifecycle';
  end if;
  if exists (
    select 1 from public.sport_draw_matches where draw_id = draw.id and fixture_id is not null
      and app_private.sport_fixture_has_play(fixture_id)
  ) then raise exception 'Matches in this draw have already been played, so it can no longer be redrawn'; end if;

  with removed as (delete from public.sport_draw_matches where draw_id = draw.id returning fixture_id)
  delete from public.sport_fixtures where id in (select fixture_id from removed);
  update public.sport_draws set status = 'DRAFT', confirmed_at = null, version = version + 1, updated_at = now()
  where id = draw.id;
  update public.sport_competitions set schedule_version = schedule_version + 1, updated_at = now() where id = selected.id;
  perform app_private.refresh_sport_competition_results(selected.id);
  perform app_private.write_sport_audit(selected.sport_id, 'COMPETITION', selected.id, 'DRAW_REOPENED',
    jsonb_build_object('draw_id', draw.id, 'division_key', draw.division_key, 'format', draw.format));
end;
$$;

-- A time and place for a match whose entrants are still unknown, such as the final.
create or replace function app_private.plan_sport_draw_match(
  p_draw_match_id uuid, p_venue_id uuid, p_court text, p_scheduled_at timestamptz, p_duration_minutes integer
)
returns void language plpgsql security definer set search_path = public
as $$
declare draw_match public.sport_draw_matches%rowtype;
declare selected public.sport_competitions%rowtype;
begin
  select * into draw_match from public.sport_draw_matches where id = p_draw_match_id for update;
  if not found then raise exception 'Draw match was not found'; end if;
  selected := app_private.require_managed_competition(draw_match.competition_id);
  if selected.lifecycle not in ('DRAFT', 'REGISTRATION_LOCKED', 'PUBLISHED', 'LIVE') then
    raise exception 'Matches cannot be scheduled in the current lifecycle';
  end if;
  if draw_match.fixture_id is not null then raise exception 'Both entrants are known now; reload and change the match itself'; end if;
  if draw_match.winner_entry_id is not null then raise exception 'This entrant goes through without playing'; end if;
  if p_venue_id is not null and not exists (
    select 1 from public.sport_competition_venues where id = p_venue_id and competition_id = selected.id
  ) then raise exception 'That venue is not part of this competition'; end if;
  update public.sport_draw_matches set venue_id = p_venue_id, court = nullif(trim(p_court), ''),
    scheduled_at = p_scheduled_at, duration_minutes = p_duration_minutes
  where id = draw_match.id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Guards that keep a bracket able to finish
-- ---------------------------------------------------------------------------

create or replace function app_private.guard_sport_knockout_cancellation()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if app_private.is_sport_knockout_fixture(new.id) then
    raise exception 'A knockout match decides who goes through. Award a walkover instead of cancelling it';
  end if;
  return new;
end;
$$;
create trigger sport_fixture_guard_knockout_cancellation
before update of status on public.sport_fixtures
for each row when (new.status = 'CANCELLED' and old.status <> 'CANCELLED')
execute function app_private.guard_sport_knockout_cancellation();

create or replace function app_private.guard_sport_knockout_tie_matches()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if app_private.is_sport_knockout_fixture(new.fixture_id)
    and (select count(*) from public.sport_fixture_matches where fixture_id = new.fixture_id) % 2 = 0 then
    raise exception 'A knockout tie needs an odd number of matches so that one side wins';
  end if;
  return null;
end;
$$;
-- Deferred: a tie's matches are replaced together.
create constraint trigger sport_fixture_match_guard_knockout_tie
after insert on public.sport_fixture_matches deferrable initially deferred
for each row execute function app_private.guard_sport_knockout_tie_matches();

-- ---------------------------------------------------------------------------
-- Client commands and permissions
-- ---------------------------------------------------------------------------

create or replace function public.save_sport_draw(
  p_competition_id uuid, p_division_key text, p_format text, p_layout jsonb, p_seeds uuid[],
  p_legs integer, p_tie_matches jsonb, p_expected_version integer
)
returns jsonb language sql security definer set search_path = public
as $$ select app_private.save_sport_draw(p_competition_id, p_division_key, p_format, p_layout, p_seeds, p_legs, p_tie_matches, p_expected_version) $$;
create or replace function public.delete_sport_draw(p_draw_id uuid)
returns void language sql security definer set search_path = public
as $$ select app_private.delete_sport_draw(p_draw_id) $$;
create or replace function public.confirm_sport_draw(p_draw_id uuid, p_expected_version integer)
returns jsonb language sql security definer set search_path = public
as $$ select app_private.confirm_sport_draw(p_draw_id, p_expected_version) $$;
create or replace function public.reopen_sport_draw(p_draw_id uuid)
returns void language sql security definer set search_path = public
as $$ select app_private.reopen_sport_draw(p_draw_id) $$;
create or replace function public.plan_sport_draw_match(
  p_draw_match_id uuid, p_venue_id uuid, p_court text, p_scheduled_at timestamptz, p_duration_minutes integer
)
returns void language sql security definer set search_path = public
as $$ select app_private.plan_sport_draw_match(p_draw_match_id, p_venue_id, p_court, p_scheduled_at, p_duration_minutes) $$;

revoke all on function
  app_private.is_sport_knockout_fixture(uuid),
  app_private.validate_sport_draw_layout(uuid, text, text, jsonb, integer),
  app_private.save_sport_draw(uuid, text, text, jsonb, uuid[], integer, jsonb, integer),
  app_private.delete_sport_draw(uuid),
  app_private.create_sport_draw_fixtures(uuid),
  app_private.sport_fixture_has_play(uuid),
  app_private.set_sport_draw_match_winner(uuid, uuid),
  app_private.advance_sport_draw_after_result(),
  app_private.confirm_sport_draw(uuid, integer),
  app_private.reopen_sport_draw(uuid),
  app_private.plan_sport_draw_match(uuid, uuid, text, timestamptz, integer),
  app_private.guard_sport_knockout_cancellation(),
  app_private.guard_sport_knockout_tie_matches()
from public, anon, authenticated;

revoke all on function
  public.save_sport_draw(uuid, text, text, jsonb, uuid[], integer, jsonb, integer),
  public.delete_sport_draw(uuid),
  public.confirm_sport_draw(uuid, integer),
  public.reopen_sport_draw(uuid),
  public.plan_sport_draw_match(uuid, uuid, text, timestamptz, integer)
from public, anon;
grant execute on function
  public.save_sport_draw(uuid, text, text, jsonb, uuid[], integer, jsonb, integer),
  public.delete_sport_draw(uuid),
  public.confirm_sport_draw(uuid, integer),
  public.reopen_sport_draw(uuid),
  public.plan_sport_draw_match(uuid, uuid, text, timestamptz, integer)
to authenticated;

-- Existing tables are now ranked within each division.
select app_private.refresh_sport_competition_results(competition.id)
from public.sport_competitions competition
where exists (select 1 from public.sport_competition_standings where competition_id = competition.id);
