-- Makes non-cricket competitions finishable:
--   * the final point and the match completion are saved together;
--   * retirements, walkovers and abandoned matches end a match;
--   * organisers can award a walkover for a fixture nobody scored;
--   * a finished result can be reopened and put right;
--   * the table and player statistics refresh by themselves after every result.
-- Existing clients keep working: a separate COMPLETED event is still accepted.

-- ---------------------------------------------------------------------------
-- How a match ended
-- ---------------------------------------------------------------------------

alter table public.sport_scoring_matches
  add column winner_side smallint check (winner_side in (0, 1)),
  add column outcome text check (outcome in ('SCORED', 'RETIREMENT', 'WALKOVER', 'AWARDED'));

alter table public.sport_fixture_results
  add column outcome text not null default 'SCORED'
    check (outcome in ('SCORED', 'RETIREMENT', 'WALKOVER', 'AWARDED')),
  add column recorded_by uuid references public.profiles(id) on delete set null,
  add column reason text;

alter table public.sport_fixture_match_results
  add column outcome text not null default 'SCORED'
    check (outcome in ('SCORED', 'RETIREMENT', 'WALKOVER', 'AWARDED'));

-- Set only when a whole team tie is decided without playing its rubbers.
alter table public.sport_team_tie_states
  add column outcome text check (outcome in ('WALKOVER'));

comment on column public.sport_scoring_matches.outcome is
  'SCORED: played out. RETIREMENT: a side stopped after play began. WALKOVER: a side never played. AWARDED: an organiser decided an abandoned match.';

update public.sport_scoring_matches scoring set
  outcome = 'SCORED',
  winner_side = case coalesce(
      (select result.winner_entry_id from public.sport_fixture_results result where result.scoring_match_id = scoring.id),
      (select result.winner_entry_id from public.sport_fixture_match_results result where result.fixture_match_id = scoring.fixture_match_id)
    )
    when scoring.entrant_a_id then 0
    when scoring.entrant_b_id then 1
    else (
      select (event.payload->>'winner_side')::smallint
      from public.sport_scoring_events event
      where event.scoring_match_id = scoring.id and event.kind = 'COMPLETED'
        and event.payload->>'winner_side' in ('0', '1')
      order by event.sequence desc limit 1
    )
  end
where scoring.status = 'COMPLETED';

-- ---------------------------------------------------------------------------
-- Table and statistics
-- ---------------------------------------------------------------------------

create or replace function app_private.write_sport_competition_standings(p_competition_id uuid)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare rule public.sport_competition_points_rules%rowtype;
declare standings_count integer;
begin
  -- Two matches can finish at the same moment; rebuild one at a time.
  perform pg_advisory_xact_lock(hashtextextended('sport-results:' || p_competition_id::text, 0));
  select * into rule from public.sport_competition_points_rules where competition_id = p_competition_id;
  if not found then raise exception 'Competition points rules were not found'; end if;

  delete from public.sport_competition_standings where competition_id = p_competition_id;
  insert into public.sport_competition_standings(competition_id, entry_id, points_rule_version)
  select p_competition_id, id, rule.version from public.sport_competition_entries
  where competition_id = p_competition_id and status = 'APPROVED';

  -- A clinched tie is decided even while its remaining rubbers are unplayed.
  with outcomes as (
    select fixture.entrant_a_id, fixture.entrant_b_id, result.winner_entry_id, result.outcome
    from public.sport_fixtures fixture
    join public.sport_fixture_results result on result.fixture_id = fixture.id
    where fixture.competition_id = p_competition_id and fixture.status <> 'CANCELLED'
    union all
    select fixture.entrant_a_id, fixture.entrant_b_id, state.winner_entry_id, coalesce(state.outcome, 'SCORED')
    from public.sport_fixtures fixture
    join public.sport_team_tie_states state on state.fixture_id = fixture.id
    where fixture.competition_id = p_competition_id and fixture.status <> 'CANCELLED'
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
      and fixture.status <> 'CANCELLED'
    group by side.entry_id
  )
  update public.sport_competition_standings standing set
    rubbers_won = rubbers.won, rubbers_lost = rubbers.lost
  from rubbers
  where standing.competition_id = p_competition_id and standing.entry_id = rubbers.entry_id;

  -- Entrants that cannot be separated share a rank.
  with ranked as (
    select entry_id, rank() over (order by points desc, won desc, (rubbers_won - rubbers_lost) desc)::integer place
    from public.sport_competition_standings where competition_id = p_competition_id
  )
  update public.sport_competition_standings standing set rank = ranked.place, computed_at = now()
  from ranked
  where standing.competition_id = p_competition_id and standing.entry_id = ranked.entry_id;

  select count(*) into standings_count from public.sport_competition_standings where competition_id = p_competition_id;
  return jsonb_build_object('competition_id', p_competition_id, 'points_rule_version', rule.version,
    'standings_count', standings_count);
end;
$$;

-- Players come from sport_scoring_match_players. The previous version read
-- profile ids out of side_a_players/side_b_players, which hold display names,
-- so it counted nobody and failed on every doubles match.
create or replace function app_private.write_sport_player_statistics(p_competition_id uuid)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare player_rows integer;
declare partnership_rows integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('sport-results:' || p_competition_id::text, 0));
  delete from public.sport_player_statistics where competition_id = p_competition_id;
  delete from public.sport_partnership_statistics where competition_id = p_competition_id;

  -- Walkovers are counted apart: nobody played, so they are not wins or losses.
  insert into public.sport_player_statistics(
    sport_profile_id, sport_id, competition_id, match_format, opponent_profile_id, period_start,
    matches_played, wins, losses, retirements, walkovers, display_name_snapshot
  )
  select player.sport_profile_id, scoring.sport_id, scoring.competition_id, scoring.match_format,
    opponent.sport_profile_id, date_trunc('year', coalesce(scoring.completed_at, scoring.updated_at))::date,
    count(*) filter (where scoring.outcome <> 'WALKOVER'),
    count(*) filter (where scoring.outcome <> 'WALKOVER' and scoring.winner_side = player.side),
    count(*) filter (where scoring.outcome <> 'WALKOVER' and scoring.winner_side <> player.side),
    count(*) filter (where scoring.outcome = 'RETIREMENT'),
    count(*) filter (where scoring.outcome = 'WALKOVER'),
    profile.display_name
  from public.sport_scoring_matches scoring
  join public.sport_fixtures fixture on fixture.id = scoring.fixture_id and fixture.status <> 'CANCELLED'
  join public.sport_scoring_match_players player on player.scoring_match_id = scoring.id
  join public.sport_scoring_match_players opponent on opponent.scoring_match_id = scoring.id and opponent.side <> player.side
  join public.sport_profiles profile on profile.id = player.sport_profile_id
  where scoring.competition_id = p_competition_id and scoring.status = 'COMPLETED' and scoring.winner_side is not null
  group by player.sport_profile_id, scoring.sport_id, scoring.competition_id, scoring.match_format,
    opponent.sport_profile_id, date_trunc('year', coalesce(scoring.completed_at, scoring.updated_at))::date,
    profile.display_name;
  get diagnostics player_rows = row_count;

  insert into public.sport_partnership_statistics(
    sport_id, competition_id, player_a_profile_id, player_b_profile_id, matches_played, wins
  )
  select scoring.sport_id, scoring.competition_id, player.sport_profile_id, partner.sport_profile_id,
    count(*), count(*) filter (where scoring.winner_side = player.side)
  from public.sport_scoring_matches scoring
  join public.sport_fixtures fixture on fixture.id = scoring.fixture_id and fixture.status <> 'CANCELLED'
  join public.sport_scoring_match_players player on player.scoring_match_id = scoring.id
  join public.sport_scoring_match_players partner on partner.scoring_match_id = scoring.id
    and partner.side = player.side and partner.sport_profile_id > player.sport_profile_id
  where scoring.competition_id = p_competition_id and scoring.status = 'COMPLETED'
    and scoring.winner_side is not null and scoring.outcome <> 'WALKOVER'
  group by scoring.sport_id, scoring.competition_id, player.sport_profile_id, partner.sport_profile_id;
  get diagnostics partnership_rows = row_count;
  return jsonb_build_object('player_rows', player_rows, 'partnership_rows', partnership_rows);
end;
$$;

create or replace function app_private.refresh_sport_competition_results(p_competition_id uuid)
returns void language plpgsql security definer set search_path = public
as $$
begin
  if p_competition_id is null then return; end if;
  perform app_private.write_sport_competition_standings(p_competition_id);
  perform app_private.write_sport_player_statistics(p_competition_id);
end;
$$;

create or replace function app_private.rebuild_sport_competition_projections(p_competition_id uuid)
returns jsonb language plpgsql security definer set search_path = public
as $$
begin
  if not app_private.can_read_sport_competition(p_competition_id) then raise exception 'Competition was not found'; end if;
  return app_private.write_sport_competition_standings(p_competition_id);
end;
$$;

create or replace function app_private.rebuild_sport_player_statistics(p_competition_id uuid)
returns jsonb language plpgsql security definer set search_path = public
as $$
begin
  if not app_private.can_read_sport_competition(p_competition_id) then raise exception 'Competition was not found'; end if;
  return app_private.write_sport_player_statistics(p_competition_id);
end;
$$;

create or replace function app_private.list_my_sport_statistics()
returns table(sport_code text, matches_played bigint, wins bigint, losses bigint)
language sql stable security definer set search_path = public
as $$
  select sport.code, count(distinct scoring.id),
    count(distinct scoring.id) filter (where scoring.winner_side = player.side),
    count(distinct scoring.id) filter (where scoring.winner_side <> player.side)
  from public.sport_scoring_match_players player
  join public.sport_scoring_matches scoring on scoring.id = player.scoring_match_id
  join public.sports sport on sport.id = scoring.sport_id
  where player.account_id = (select auth.uid())
    and scoring.status = 'COMPLETED' and scoring.outcome is distinct from 'WALKOVER'
  group by sport.code order by sport.code
$$;

-- A cancelled fixture no longer counts towards the table.
create or replace function app_private.refresh_sport_results_after_fixture_status()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if exists (select 1 from public.sport_fixture_results where fixture_id = new.id)
    or exists (select 1 from public.sport_team_tie_states where fixture_id = new.id) then
    perform app_private.refresh_sport_competition_results(new.competition_id);
  end if;
  return new;
end;
$$;

create trigger sport_fixture_status_refresh_results
after update of status on public.sport_fixtures
for each row when (old.status is distinct from new.status)
execute function app_private.refresh_sport_results_after_fixture_status();

-- ---------------------------------------------------------------------------
-- Recording results
-- ---------------------------------------------------------------------------

create or replace function app_private.write_sport_rubber_result(
  p_fixture_match_id uuid, p_winner_entry_id uuid, p_outcome text, p_reason text
)
returns void language plpgsql security definer set search_path = public
as $$
declare rubber public.sport_fixture_matches%rowtype;
declare fixture public.sport_fixtures%rowtype;
declare sport_id_value uuid;
begin
  select * into rubber from public.sport_fixture_matches where id = p_fixture_match_id;
  select * into fixture from public.sport_fixtures where id = rubber.fixture_id for update;
  if not found or not app_private.can_control_sport_team_tie(fixture.id) then raise exception 'Only an assigned official or competition manager can record a rubber outcome'; end if;
  if p_winner_entry_id is null or p_winner_entry_id not in (fixture.entrant_a_id, fixture.entrant_b_id)
    or nullif(trim(p_reason), '') is null then raise exception 'Choose a tie entrant and provide an audit reason'; end if;
  if not exists (select 1 from public.sport_team_tie_states where fixture_id = fixture.id and status in ('IN_PROGRESS', 'CLINCHED')) then
    raise exception 'Start and lock the team tie before recording outcomes';
  end if;
  insert into public.sport_fixture_match_results(
    fixture_match_id, fixture_id, competition_id, winner_entry_id, status, outcome, recorded_by, recorded_at, reason
  ) values (
    rubber.id, fixture.id, fixture.competition_id, p_winner_entry_id, 'COMPLETED', p_outcome, (select auth.uid()), now(), trim(p_reason)
  ) on conflict (fixture_match_id) do update set
    winner_entry_id = excluded.winner_entry_id, status = 'COMPLETED', outcome = excluded.outcome,
    recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at, reason = excluded.reason;
  perform app_private.recalculate_sport_team_tie_state(fixture.id);
  select sport_id into sport_id_value from public.sport_competitions where id = fixture.competition_id;
  perform app_private.write_sport_audit(sport_id_value, 'FIXTURE', fixture.id, 'TEAM_TIE_RUBBER_OUTCOME_RECORDED',
    jsonb_build_object('fixture_match_id', rubber.id, 'winner_entry_id', p_winner_entry_id, 'outcome', p_outcome, 'reason', p_reason));
end;
$$;

create or replace function app_private.record_sport_team_tie_rubber_result(
  p_fixture_match_id uuid, p_winner_entry_id uuid, p_reason text
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare rubber public.sport_fixture_matches%rowtype;
begin
  perform app_private.write_sport_rubber_result(p_fixture_match_id, p_winner_entry_id, 'SCORED', p_reason);
  select * into rubber from public.sport_fixture_matches where id = p_fixture_match_id;
  perform app_private.refresh_sport_competition_results(rubber.competition_id);
  return app_private.get_sport_team_tie_state(rubber.fixture_id);
end;
$$;

-- Ends a scoring match with a winner and carries the result to its fixture,
-- the table and the statistics. Callers check permission and lock the match.
create or replace function app_private.finish_sport_scoring_match(
  p_scoring_match_id uuid, p_winner_side smallint, p_outcome text, p_reason text
)
returns void language plpgsql security definer set search_path = public
as $$
declare scoring public.sport_scoring_matches%rowtype;
declare winner_entry uuid;
begin
  update public.sport_scoring_matches set
    status = 'COMPLETED', winner_side = p_winner_side, outcome = p_outcome,
    completed_at = now(), completed_by = (select auth.uid()), updated_at = now()
  where id = p_scoring_match_id
  returning * into scoring;
  if scoring.fixture_id is null then return; end if;

  winner_entry := case p_winner_side when 0 then scoring.entrant_a_id when 1 then scoring.entrant_b_id end;
  if winner_entry is null then raise exception 'Completion must name a fixture entrant as winner'; end if;
  if scoring.fixture_match_id is not null then
    if exists (select 1 from public.sport_fixture_match_results where fixture_match_id = scoring.fixture_match_id and status = 'COMPLETED') then
      raise exception 'This rubber result was already propagated';
    end if;
    perform app_private.write_sport_rubber_result(scoring.fixture_match_id, winner_entry, p_outcome, p_reason);
  else
    insert into public.sport_fixture_results(
      fixture_id, competition_id, winner_entry_id, scoring_match_id, outcome, recorded_by, reason
    ) values (
      scoring.fixture_id, scoring.competition_id, winner_entry, scoring.id, p_outcome, (select auth.uid()), p_reason
    ) on conflict (fixture_id) do nothing;
    if not found then raise exception 'This fixture already has a result'; end if;
    perform app_private.write_sport_audit(scoring.sport_id, 'FIXTURE', scoring.fixture_id, 'SPORT_RESULT_RECORDED',
      jsonb_build_object('scoring_match_id', scoring.id, 'winner_entry_id', winner_entry, 'outcome', p_outcome, 'reason', p_reason));
  end if;
  perform app_private.refresh_sport_competition_results(scoring.competition_id);
end;
$$;

-- The winner named by an event: the fixture entrant when given, else the side.
create or replace function app_private.sport_event_winner_side(
  p_match public.sport_scoring_matches, p_payload jsonb
)
returns smallint language plpgsql stable set search_path = public
as $$
declare entry_id_value uuid := nullif(p_payload->>'winner_entry_id', '')::uuid;
begin
  if p_match.fixture_id is not null and entry_id_value is not null then
    if entry_id_value = p_match.entrant_a_id then return 0; end if;
    if entry_id_value = p_match.entrant_b_id then return 1; end if;
    raise exception 'Completion must name a fixture entrant as winner';
  end if;
  if p_payload->>'winner_side' in ('0', '1') then return (p_payload->>'winner_side')::smallint; end if;
  return null;
end;
$$;

-- POINT may carry `completion` {winner_side, winner_entry_id, headline_score}:
-- the point and the result are then saved together, so a dropped connection
-- can no longer leave a match won but never completed.
create or replace function app_private.append_sport_scoring_event(
  p_scoring_match_id uuid, p_client_event_id uuid, p_expected_sequence integer, p_lease_token uuid,
  p_kind text, p_payload jsonb, p_reverses_client_event_id uuid default null
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare scoring public.sport_scoring_matches%rowtype;
declare lease public.sport_scoring_leases%rowtype;
declare existing public.sport_scoring_events%rowtype;
declare kind_value text := upper(trim(p_kind));
declare completion jsonb;
declare next_sequence integer;
declare winner smallint;
begin
  select * into existing from public.sport_scoring_events where scoring_match_id = p_scoring_match_id and client_event_id = p_client_event_id;
  if found then
    return jsonb_build_object('duplicate', true, 'sequence', existing.sequence,
      'completed', exists (select 1 from public.sport_scoring_matches where id = p_scoring_match_id and status = 'COMPLETED'));
  end if;
  select * into scoring from public.sport_scoring_matches where id = p_scoring_match_id for update;
  if not found or not app_private.can_score_sport_scoring_match(p_scoring_match_id) then raise exception 'Only an assigned official, competition manager, or standalone match creator can score this match'; end if;
  select * into lease from public.sport_scoring_leases where scoring_match_id = scoring.id for update;
  if not found or lease.lease_token <> p_lease_token or lease.account_id <> (select auth.uid()) or lease.expires_at <= now() then raise exception 'Scoring lease expired or belongs to another device'; end if;
  if scoring.current_sequence <> p_expected_sequence then raise exception 'Score changed; reconcile before submitting more events'; end if;
  if scoring.status in ('COMPLETED', 'ABANDONED') then raise exception 'Completed or abandoned matches cannot receive new scoring events'; end if;
  if kind_value is null or kind_value not in ('POINT', 'SERVICE_CHANGED', 'END_CHANGED', 'OPTION_SET', 'RETIREMENT', 'WALKOVER', 'ABANDONED', 'CORRECTION', 'UNDO', 'COMPLETED')
    or p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'Unsupported scoring event'; end if;
  if p_reverses_client_event_id is not null and not exists (select 1 from public.sport_scoring_events where scoring_match_id = scoring.id and client_event_id = p_reverses_client_event_id) then raise exception 'Correction references an unknown scoring event'; end if;

  if kind_value = 'POINT' and p_payload ? 'completion' then
    completion := p_payload->'completion';
    if jsonb_typeof(completion) <> 'object' then raise exception 'Unsupported scoring event'; end if;
    winner := app_private.sport_event_winner_side(scoring, completion);
    if winner is null then raise exception 'Completion must name the winning side'; end if;
  elsif kind_value in ('RETIREMENT', 'WALKOVER') then
    winner := app_private.sport_event_winner_side(scoring, p_payload);
    if winner is null then raise exception 'Name the side that goes through'; end if;
  elsif kind_value = 'COMPLETED' then
    winner := app_private.sport_event_winner_side(scoring, p_payload);
  end if;

  next_sequence := scoring.current_sequence + 1;
  insert into public.sport_scoring_events(scoring_match_id, sequence, client_event_id, kind, payload, reverses_client_event_id, created_by)
  values (scoring.id, next_sequence, p_client_event_id, kind_value, p_payload - 'completion', p_reverses_client_event_id, (select auth.uid()));
  if completion is not null then
    next_sequence := next_sequence + 1;
    insert into public.sport_scoring_events(scoring_match_id, sequence, client_event_id, kind, payload, created_by)
    values (scoring.id, next_sequence, gen_random_uuid(), 'COMPLETED',
      completion || jsonb_build_object('winner_side', winner,
        'winner_entry_id', case winner when 0 then scoring.entrant_a_id else scoring.entrant_b_id end),
      (select auth.uid()));
  end if;
  update public.sport_scoring_leases set expires_at = now() + interval '10 minutes', updated_at = now() where scoring_match_id = scoring.id;
  update public.sport_scoring_matches set
    current_sequence = next_sequence,
    status = case when kind_value = 'ABANDONED' then 'ABANDONED' else status end,
    updated_at = now()
  where id = scoring.id;

  if completion is not null or kind_value = 'COMPLETED' then
    perform app_private.finish_sport_scoring_match(scoring.id, winner, 'SCORED', 'Authoritative scoring completion');
  elsif kind_value in ('RETIREMENT', 'WALKOVER') then
    perform app_private.finish_sport_scoring_match(scoring.id, winner, kind_value,
      coalesce(nullif(trim(p_payload->>'reason'), ''), initcap(kind_value) || ' recorded by the scorer'));
  end if;
  return jsonb_build_object('duplicate', false, 'sequence', next_sequence,
    'completed', completion is not null or kind_value in ('COMPLETED', 'RETIREMENT', 'WALKOVER'));
end;
$$;

create or replace function app_private.require_open_sport_results(p_competition_id uuid)
returns void language plpgsql stable security definer set search_path = public
as $$
begin
  if p_competition_id is not null and not exists (
    select 1 from public.sport_competitions where id = p_competition_id and lifecycle in ('PUBLISHED', 'LIVE', 'COMPLETED')
  ) then raise exception 'Results can be changed only while a competition is published, live or completed'; end if;
end;
$$;

-- Puts a finished or abandoned match back in play with its score intact.
create or replace function app_private.reopen_sport_scoring_match(p_scoring_match_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public
as $$
declare scoring public.sport_scoring_matches%rowtype;
begin
  select * into scoring from public.sport_scoring_matches where id = p_scoring_match_id for update;
  if not found or not app_private.can_score_sport_scoring_match(scoring.id) then raise exception 'Only an assigned official, competition manager, or standalone match creator can reopen this match'; end if;
  if scoring.status not in ('COMPLETED', 'ABANDONED') then raise exception 'Only a finished or abandoned match can be reopened'; end if;
  if length(trim(coalesce(p_reason, ''))) not between 3 and 500 then raise exception 'A reason for reopening this match is required'; end if;
  perform app_private.require_open_sport_results(scoring.competition_id);

  if scoring.fixture_id is not null then
    perform 1 from public.sport_fixtures where id = scoring.fixture_id for update;
    if scoring.status = 'COMPLETED' then
      insert into public.sport_result_revisions(scoring_match_id, previous_winner_entry_id, revised_winner_entry_id, reason, revised_by)
      values (scoring.id, case scoring.winner_side when 0 then scoring.entrant_a_id when 1 then scoring.entrant_b_id end,
        null, trim(p_reason), (select auth.uid()));
    end if;
    if scoring.fixture_match_id is null then
      delete from public.sport_fixture_results where fixture_id = scoring.fixture_id;
    else
      delete from public.sport_fixture_match_results where fixture_match_id = scoring.fixture_match_id;
      perform app_private.recalculate_sport_team_tie_state(scoring.fixture_id);
    end if;
    perform app_private.write_sport_audit(scoring.sport_id, 'FIXTURE', scoring.fixture_id, 'SPORT_RESULT_REOPENED',
      jsonb_build_object('scoring_match_id', scoring.id, 'reason', trim(p_reason)));
  end if;

  insert into public.sport_scoring_events(scoring_match_id, sequence, client_event_id, kind, payload, created_by)
  values (scoring.id, scoring.current_sequence + 1, gen_random_uuid(), 'CORRECTION',
    jsonb_build_object('action', 'REOPENED', 'reason', trim(p_reason)), (select auth.uid()));
  update public.sport_scoring_matches set
    status = case when exists (select 1 from public.sport_scoring_events where scoring_match_id = scoring.id and kind = 'POINT') then 'LIVE' else 'SCHEDULED' end,
    current_sequence = scoring.current_sequence + 1, winner_side = null, outcome = null,
    completed_at = null, completed_by = null, updated_at = now()
  where id = scoring.id;
  perform app_private.refresh_sport_competition_results(scoring.competition_id);
end;
$$;

-- An organiser or the fixture's official awards a fixture, one rubber, or
-- (tournament fixture, no rubber given) a whole team tie that was never played.
create or replace function app_private.award_sport_fixture(
  p_fixture_id uuid, p_fixture_match_id uuid, p_winner_entry_id uuid, p_reason text
)
returns void language plpgsql security definer set search_path = public
as $$
declare fixture public.sport_fixtures%rowtype;
declare competition public.sport_competitions%rowtype;
declare scoring public.sport_scoring_matches%rowtype;
declare has_points boolean;
declare side_value smallint;
begin
  if not app_private.can_control_sport_team_tie(p_fixture_id) then raise exception 'Only an assigned official or competition manager can award this fixture'; end if;
  -- Same lock order as scoring: the match, then its fixture.
  select * into scoring from public.sport_scoring_matches
  where fixture_id = p_fixture_id and fixture_match_id is not distinct from p_fixture_match_id for update;
  select * into fixture from public.sport_fixtures where id = p_fixture_id for update;
  if fixture.status = 'CANCELLED' then raise exception 'This fixture was cancelled'; end if;
  if p_winner_entry_id is null or p_winner_entry_id not in (fixture.entrant_a_id, fixture.entrant_b_id) then raise exception 'Choose one of the two entrants'; end if;
  if length(trim(coalesce(p_reason, ''))) not between 3 and 500 then raise exception 'A reason for this award is required'; end if;
  perform app_private.require_open_sport_results(fixture.competition_id);
  select * into competition from public.sport_competitions where id = fixture.competition_id;
  if p_fixture_match_id is not null and not exists (
    select 1 from public.sport_fixture_matches where id = p_fixture_match_id and fixture_id = fixture.id
  ) then raise exception 'That match is not part of this fixture'; end if;
  side_value := case when p_winner_entry_id = fixture.entrant_a_id then 0 else 1 end;

  if scoring.id is not null then
    if scoring.status = 'COMPLETED' then raise exception 'This match already has a result. Clear it first'; end if;
    has_points := exists (
      select 1 from public.sport_scoring_events point
      where point.scoring_match_id = scoring.id and point.kind = 'POINT' and not exists (
        select 1 from public.sport_scoring_events undone
        where undone.scoring_match_id = scoring.id and undone.kind = 'UNDO' and undone.reverses_client_event_id = point.client_event_id
      )
    );
    if scoring.status = 'LIVE' and has_points then raise exception 'This match is being scored. End it from the scoring screen'; end if;
    insert into public.sport_scoring_events(scoring_match_id, sequence, client_event_id, kind, payload, created_by)
    values (scoring.id, scoring.current_sequence + 1, gen_random_uuid(), case when has_points then 'COMPLETED' else 'WALKOVER' end,
      jsonb_build_object('winner_side', side_value, 'winner_entry_id', p_winner_entry_id, 'reason', trim(p_reason),
        'outcome', case when has_points then 'AWARDED' else 'WALKOVER' end), (select auth.uid()));
    update public.sport_scoring_matches set current_sequence = scoring.current_sequence + 1 where id = scoring.id;
    perform app_private.finish_sport_scoring_match(scoring.id, side_value,
      case when has_points then 'AWARDED' else 'WALKOVER' end, trim(p_reason));
    return;
  end if;

  if competition.kind = 'TOURNAMENT' and p_fixture_match_id is null then
    if exists (select 1 from public.sport_scoring_matches where fixture_id = fixture.id)
      or exists (select 1 from public.sport_fixture_match_results where fixture_id = fixture.id and status = 'COMPLETED') then
      raise exception 'Matches in this tie have already started. Award the remaining matches one by one';
    end if;
    if exists (select 1 from public.sport_team_tie_states where fixture_id = fixture.id and status = 'COMPLETED') then
      raise exception 'This tie already has a result. Clear it first';
    end if;
    insert into public.sport_team_tie_states(fixture_id, competition_id, status, winner_entry_id, clinched_at, outcome)
    values (fixture.id, fixture.competition_id, 'COMPLETED', p_winner_entry_id, now(), 'WALKOVER')
    on conflict (fixture_id) do update set status = 'COMPLETED', winner_entry_id = excluded.winner_entry_id,
      clinched_at = now(), outcome = 'WALKOVER', updated_at = now();
  elsif p_fixture_match_id is not null then
    if exists (select 1 from public.sport_fixture_match_results where fixture_match_id = p_fixture_match_id and status = 'COMPLETED') then
      raise exception 'This match already has a result. Clear it first';
    end if;
    perform app_private.write_sport_rubber_result(p_fixture_match_id, p_winner_entry_id, 'WALKOVER', trim(p_reason));
  else
    if exists (select 1 from public.sport_fixture_results where fixture_id = fixture.id) then
      raise exception 'This match already has a result. Clear it first';
    end if;
    insert into public.sport_fixture_results(fixture_id, competition_id, winner_entry_id, outcome, recorded_by, reason)
    values (fixture.id, fixture.competition_id, p_winner_entry_id, 'WALKOVER', (select auth.uid()), trim(p_reason));
  end if;
  perform app_private.write_sport_audit(competition.sport_id, 'FIXTURE', fixture.id, 'SPORT_WALKOVER_AWARDED',
    jsonb_build_object('fixture_match_id', p_fixture_match_id, 'winner_entry_id', p_winner_entry_id, 'reason', trim(p_reason)));
  perform app_private.refresh_sport_competition_results(fixture.competition_id);
end;
$$;

-- Removes a result. A scored match goes back in play with its score intact.
create or replace function app_private.clear_sport_fixture_result(
  p_fixture_id uuid, p_fixture_match_id uuid, p_reason text
)
returns void language plpgsql security definer set search_path = public
as $$
declare fixture public.sport_fixtures%rowtype;
declare scoring public.sport_scoring_matches%rowtype;
declare tie public.sport_team_tie_states%rowtype;
declare sport_id_value uuid;
begin
  if not app_private.can_control_sport_team_tie(p_fixture_id) then raise exception 'Only an assigned official or competition manager can clear this result'; end if;
  select * into scoring from public.sport_scoring_matches
  where fixture_id = p_fixture_id and fixture_match_id is not distinct from p_fixture_match_id and status = 'COMPLETED' for update;
  if found then
    perform app_private.reopen_sport_scoring_match(scoring.id, p_reason);
    return;
  end if;
  select * into fixture from public.sport_fixtures where id = p_fixture_id for update;
  if length(trim(coalesce(p_reason, ''))) not between 3 and 500 then raise exception 'A reason for clearing this result is required'; end if;
  perform app_private.require_open_sport_results(fixture.competition_id);
  select * into tie from public.sport_team_tie_states where fixture_id = fixture.id;

  if p_fixture_match_id is not null then
    delete from public.sport_fixture_match_results where fixture_match_id = p_fixture_match_id and fixture_id = fixture.id;
    if not found then raise exception 'There is no result to clear'; end if;
    perform app_private.recalculate_sport_team_tie_state(fixture.id);
  elsif tie.outcome = 'WALKOVER' then
    if tie.started_at is null then
      delete from public.sport_team_tie_states where fixture_id = fixture.id;
    else
      update public.sport_team_tie_states set status = 'IN_PROGRESS', winner_entry_id = null, clinched_at = null,
        outcome = null, updated_at = now() where fixture_id = fixture.id;
    end if;
  else
    delete from public.sport_fixture_results where fixture_id = fixture.id;
    if not found then raise exception 'There is no result to clear'; end if;
  end if;
  select sport_id into sport_id_value from public.sport_competitions where id = fixture.competition_id;
  perform app_private.write_sport_audit(sport_id_value, 'FIXTURE', fixture.id, 'SPORT_RESULT_CLEARED',
    jsonb_build_object('fixture_match_id', p_fixture_match_id, 'reason', trim(p_reason)));
  perform app_private.refresh_sport_competition_results(fixture.competition_id);
end;
$$;

create or replace function app_private.correct_sport_scoring_result(
  p_scoring_match_id uuid, p_winner_entry_id uuid, p_reason text
)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare scoring public.sport_scoring_matches%rowtype;
declare previous_winner uuid;
begin
  select * into scoring from public.sport_scoring_matches where id = p_scoring_match_id for update;
  if not found or not app_private.can_score_sport_scoring_match(scoring.id) then
    raise exception 'Only an assigned official or competition manager can correct this result';
  end if;
  if scoring.status <> 'COMPLETED' or scoring.fixture_id is null or p_winner_entry_id is null
    or p_winner_entry_id not in (scoring.entrant_a_id, scoring.entrant_b_id)
    or nullif(trim(p_reason), '') is null then
    raise exception 'A completed match, valid winner, and correction reason are required';
  end if;
  if scoring.fixture_match_id is null then
    select winner_entry_id into previous_winner from public.sport_fixture_results where scoring_match_id = scoring.id;
    update public.sport_fixture_results set winner_entry_id = p_winner_entry_id where scoring_match_id = scoring.id;
  else
    select winner_entry_id into previous_winner from public.sport_fixture_match_results where fixture_match_id = scoring.fixture_match_id;
    update public.sport_fixture_match_results set winner_entry_id = p_winner_entry_id,
      recorded_by = (select auth.uid()), recorded_at = now(), reason = trim(p_reason)
    where fixture_match_id = scoring.fixture_match_id;
    perform app_private.recalculate_sport_team_tie_state(scoring.fixture_id);
  end if;
  update public.sport_scoring_matches set winner_side = case when p_winner_entry_id = scoring.entrant_a_id then 0 else 1 end,
    updated_at = now() where id = scoring.id;
  insert into public.sport_result_revisions(scoring_match_id, previous_winner_entry_id, revised_winner_entry_id, reason, revised_by)
  values (scoring.id, previous_winner, p_winner_entry_id, trim(p_reason), (select auth.uid()));
  perform app_private.refresh_sport_competition_results(scoring.competition_id);
  return jsonb_build_object('previous_winner_entry_id', previous_winner, 'winner_entry_id', p_winner_entry_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Guards around finished fixtures
-- ---------------------------------------------------------------------------

create or replace function app_private.guard_decided_sport_fixture_scoring()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if new.fixture_id is null then return new; end if;
  if exists (select 1 from public.sport_fixture_results where fixture_id = new.fixture_id)
    or exists (select 1 from public.sport_fixture_match_results where fixture_match_id = new.fixture_match_id and status = 'COMPLETED')
    or exists (select 1 from public.sport_team_tie_states where fixture_id = new.fixture_id and status = 'COMPLETED') then
    raise exception 'This match already has a result. Clear it before scoring';
  end if;
  return new;
end;
$$;

create trigger sport_scoring_match_guard_decided_fixture
before insert on public.sport_scoring_matches
for each row execute function app_private.guard_decided_sport_fixture_scoring();

create or replace function app_private.guard_awarded_sport_team_tie()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  raise exception 'This tie was decided by walkover. Clear the result before starting it';
end;
$$;

create trigger sport_team_tie_state_guard_awarded
before update on public.sport_team_tie_states
for each row when (old.outcome = 'WALKOVER' and new.outcome = 'WALKOVER' and new.status <> 'COMPLETED')
execute function app_private.guard_awarded_sport_team_tie();

-- Editing a tie's match list replaces every row, which would erase lineups,
-- scores and results once play has begun. Cascaded deletes are still allowed.
create or replace function app_private.guard_started_sport_tie_matches()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if exists (select 1 from public.sport_team_tie_states where fixture_id = old.fixture_id) then
    raise exception 'This tie has started, so its matches can no longer be edited';
  end if;
  return old;
end;
$$;

create trigger sport_fixture_match_guard_started_tie
before delete on public.sport_fixture_matches
for each row when (pg_trigger_depth() = 0)
execute function app_private.guard_started_sport_tie_matches();

-- ---------------------------------------------------------------------------
-- Client commands and permissions
-- ---------------------------------------------------------------------------

create or replace function public.reopen_sport_scoring_match(p_scoring_match_id uuid, p_reason text)
returns void language sql security definer set search_path = public
as $$ select app_private.reopen_sport_scoring_match(p_scoring_match_id, p_reason) $$;

create or replace function public.award_sport_fixture(
  p_fixture_id uuid, p_fixture_match_id uuid, p_winner_entry_id uuid, p_reason text
)
returns void language sql security definer set search_path = public
as $$ select app_private.award_sport_fixture(p_fixture_id, p_fixture_match_id, p_winner_entry_id, p_reason) $$;

create or replace function public.clear_sport_fixture_result(p_fixture_id uuid, p_fixture_match_id uuid, p_reason text)
returns void language sql security definer set search_path = public
as $$ select app_private.clear_sport_fixture_result(p_fixture_id, p_fixture_match_id, p_reason) $$;

revoke all on function
  app_private.write_sport_competition_standings(uuid),
  app_private.write_sport_player_statistics(uuid),
  app_private.refresh_sport_competition_results(uuid),
  app_private.refresh_sport_results_after_fixture_status(),
  app_private.write_sport_rubber_result(uuid, uuid, text, text),
  app_private.finish_sport_scoring_match(uuid, smallint, text, text),
  app_private.sport_event_winner_side(public.sport_scoring_matches, jsonb),
  app_private.require_open_sport_results(uuid),
  app_private.reopen_sport_scoring_match(uuid, text),
  app_private.award_sport_fixture(uuid, uuid, uuid, text),
  app_private.clear_sport_fixture_result(uuid, uuid, text),
  app_private.guard_decided_sport_fixture_scoring(),
  app_private.guard_awarded_sport_team_tie(),
  app_private.guard_started_sport_tie_matches()
from public, anon, authenticated;

revoke all on function
  public.reopen_sport_scoring_match(uuid, text),
  public.award_sport_fixture(uuid, uuid, uuid, text),
  public.clear_sport_fixture_result(uuid, uuid, text)
from public, anon;
grant execute on function
  public.reopen_sport_scoring_match(uuid, text),
  public.award_sport_fixture(uuid, uuid, uuid, text),
  public.clear_sport_fixture_result(uuid, uuid, text)
to authenticated;

-- Bring every competition that already has results up to date.
select app_private.refresh_sport_competition_results(competition.id)
from public.sport_competitions competition
where exists (select 1 from public.sport_fixture_results where competition_id = competition.id)
  or exists (select 1 from public.sport_team_tie_states where competition_id = competition.id);
