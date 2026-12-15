-- Live video for racquet sports (docs/streaming/badminton-streaming-requirements.md, R1).
-- A stream now belongs to either a cricket match (public.matches, as before)
-- or a racquet-sport match (public.sport_scoring_matches). Additive and safe
-- for existing cricket rows: cricket streams keep the same checks, read rule,
-- billing owner, reports and ops row. Applied migrations are not edited;
-- generated constraint names are looked up in pg_constraint, not assumed.

-- ---------------------------------------------------------------------------
-- Link column and checks
-- ---------------------------------------------------------------------------

alter table public.match_streams alter column match_id drop not null;
alter table public.match_streams
  add column sport_scoring_match_id uuid references public.sport_scoring_matches(id) on delete cascade;

-- Replace the CRICKET-only check on match_streams.sport, whatever it is named.
do $$
declare
  found_names text[];
begin
  select array_agg(c.conname order by c.conname) into found_names
  from pg_constraint c
  where c.conrelid = 'public.match_streams'::regclass and c.contype = 'c'
    and c.conkey = array[(select a.attnum from pg_attribute a
      where a.attrelid = 'public.match_streams'::regclass and a.attname = 'sport')]::smallint[];
  if coalesce(array_length(found_names, 1), 0) <> 1 then
    raise exception 'Expected one check constraint on match_streams.sport, found %', coalesce(found_names::text, 'none');
  end if;
  execute format('alter table public.match_streams drop constraint %I', found_names[1]);
end;
$$;

alter table public.match_streams
  add constraint match_streams_one_match_link
    check (num_nonnulls(match_id, sport_scoring_match_id) = 1),
  add constraint match_streams_sport_matches_link
    check (sport in ('CRICKET', 'BADMINTON', 'TENNIS', 'PADEL', 'TABLE_TENNIS', 'PICKLEBALL')
      and (match_id is not null) = (sport = 'CRICKET')),
  -- Following a sport match is self-service, so FOLLOWERS is no audience there.
  add constraint match_streams_racquet_no_followers
    check (sport = 'CRICKET' or visibility <> 'FOLLOWERS');

-- Same predicate as match_streams_one_active_or_blocked_per_match (stage 1).
create unique index match_streams_one_active_or_blocked_per_sport_match
  on public.match_streams(sport_scoring_match_id)
  where status in ('CREATED', 'LIVE', 'RECONNECTING')
    or (end_reason = 'ADMIN' and moderation_cleared_at is null);
create index match_streams_sport_match_created_idx
  on public.match_streams(sport_scoring_match_id, created_at desc)
  where sport_scoring_match_id is not null;

-- streamApi selects and filters on it (contract MatchStream.matchId).
grant select (sport_scoring_match_id) on public.match_streams to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Sport of a sport match, billing owner, who may stream
-- ---------------------------------------------------------------------------

-- StreamSport of a sport match: sports.code upper-cased with '-' as '_'.
create function app_private.sport_match_stream_sport(p_ssm_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select upper(replace(sport.code, '-', '_'))
  from public.sport_scoring_matches m
  join public.sports sport on sport.id = m.sport_id
  where m.id = p_ssm_id
$$;

-- The competition's owner, or the creator of a friendly. Both columns are
-- on delete restrict, so this is never null for an existing match.
create function app_private.stream_billing_owner_for_sport(p_ssm_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select coalesce(c.owner_account_id, m.created_by)
  from public.sport_scoring_matches m
  left join public.sport_competitions c on c.id = m.competition_id
  where m.id = p_ssm_id
$$;

revoke all on function app_private.sport_match_stream_sport(uuid), app_private.stream_billing_owner_for_sport(uuid)
  from public, anon, authenticated;
-- prepare_match_stream (security invoker, like stage 1) runs as the writer:
-- the stream-* functions' service role.
grant execute on function app_private.sport_match_stream_sport(uuid), app_private.stream_billing_owner_for_sport(uuid)
  to service_role;

-- Service-role RPC for stream-create (sport variant of get_stream_billing_owner).
create function public.get_stream_billing_owner_for_sport(p_ssm_id uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select app_private.stream_billing_owner_for_sport(p_ssm_id)
$$;
revoke all on function public.get_stream_billing_owner_for_sport(uuid) from public, anon, authenticated;
grant execute on function public.get_stream_billing_owner_for_sport(uuid) to service_role;

-- Who may stream a sport match: whoever may score it (competition managers,
-- officials of its fixture, the creator of a friendly). Whether the match is
-- still open is checked by stream-create, not here.
create function app_private.can_stream_sport_match(p_ssm_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and coalesce(app_private.can_score_sport_scoring_match(p_ssm_id), false)
$$;

-- Edge Functions call this with the signed-in user's JWT.
create function public.can_stream_sport_match(p_ssm_id uuid)
returns boolean language sql stable security invoker set search_path = '' as $$
  select app_private.can_stream_sport_match(p_ssm_id)
$$;

revoke all on function app_private.can_stream_sport_match(uuid), public.can_stream_sport_match(uuid)
  from public, anon;
grant execute on function app_private.can_stream_sport_match(uuid), public.can_stream_sport_match(uuid)
  to authenticated;

-- ---------------------------------------------------------------------------
-- Who may watch a sport-match stream
-- ---------------------------------------------------------------------------

-- The competition's non-public readers (can_read_sport_competition without its
-- PUBLIC clause): managers, officials, entrants' league players and squad members.
create function app_private.is_sport_competition_insider(p_competition_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and (
    app_private.can_manage_sport_competition(p_competition_id)
    or exists (select 1 from public.sport_fixture_officials official
      where official.competition_id = p_competition_id and official.account_id = auth.uid())
    or exists (select 1 from public.sport_competition_entries entry
      join public.sport_league_players player on player.entry_id = entry.id
      join public.sport_profiles profile on profile.id = player.sport_profile_id
      where entry.competition_id = p_competition_id and profile.account_id = auth.uid())
    or exists (select 1 from public.sport_competition_entries entry
      join public.sport_tournament_squads squad on squad.entry_id = entry.id
      join public.sport_squad_members member on member.squad_entry_id = squad.entry_id
      join public.sport_profiles profile on profile.id = member.sport_profile_id
      where entry.competition_id = p_competition_id and profile.account_id = auth.uid())
  )
$$;
revoke all on function app_private.is_sport_competition_insider(uuid) from public, anon, authenticated;

-- A stream never widens the match's own audience:
-- * PUBLIC: a match of a PUBLIC competition that is published, live, completed
--   or archived - signed-out guests included. Signed-in users also when they
--   can read the match (can_read_sport_scoring_match). Friendlies never reach
--   guests.
-- * TOURNAMENT: competition match -> its insiders and the match's players;
--   friendly -> its creator and players.
-- * FOLLOWERS: never for sport matches.
-- Anyone who may stream the match sees PUBLIC and TOURNAMENT streams.
create function app_private.can_view_sport_match_stream(p_ssm_id uuid, p_visibility text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.sport_scoring_matches m
    left join public.sport_competitions c on c.id = m.competition_id
    where m.id = p_ssm_id and p_visibility in ('PUBLIC', 'TOURNAMENT') and (
      (p_visibility = 'PUBLIC' and m.competition_id is not null
        and c.visibility = 'PUBLIC' and c.lifecycle in ('PUBLISHED', 'LIVE', 'COMPLETED', 'ARCHIVED'))
      or (auth.uid() is not null and (
        app_private.can_stream_sport_match(m.id)
        or (p_visibility = 'PUBLIC' and app_private.can_read_sport_scoring_match(m.id))
        or exists (
          select 1 from public.sport_scoring_match_players player
          where player.scoring_match_id = m.id and player.account_id = auth.uid()
        )
        or (m.competition_id is not null and app_private.is_sport_competition_insider(m.competition_id))
      ))
    )
  )
$$;

-- The read policy runs this as anon for signed-out guests.
revoke all on function app_private.can_view_sport_match_stream(uuid, text) from public, anon, authenticated;
grant execute on function app_private.can_view_sport_match_stream(uuid, text) to anon, authenticated;

-- Cricket rows keep can_view_match_stream exactly; sport rows use the new rule.
alter policy match_streams_read_audience on public.match_streams
  using (case when match_id is not null
    then app_private.can_view_match_stream(match_id, visibility)
    else app_private.can_view_sport_match_stream(sport_scoring_match_id, visibility) end);

-- ---------------------------------------------------------------------------
-- Insert/update trigger: billing owner and sport of sport-match rows
-- ---------------------------------------------------------------------------

-- Replaces the stage 1 version. Cricket rows behave exactly as before. Sport
-- rows: sport must be the match's sport; billing_owner_id is derived from the
-- match (competition owner or friendly creator), never taken from the writer.
create or replace function app_private.prepare_match_stream()
returns trigger language plpgsql set search_path = '' as $$
declare
  match_sport text;
begin
  if new.sport_scoring_match_id is not null and (tg_op = 'INSERT'
      or new.sport_scoring_match_id is distinct from old.sport_scoring_match_id
      or new.sport is distinct from old.sport) then
    match_sport := app_private.sport_match_stream_sport(new.sport_scoring_match_id);
    if match_sport is null then
      raise exception 'Sport match % not found', new.sport_scoring_match_id using errcode = '23503';
    end if;
    if new.sport is distinct from match_sport then
      raise exception 'match_streams.sport % does not match the sport match (%)', new.sport, match_sport
        using errcode = '23514';
    end if;
  end if;
  if tg_op = 'INSERT' then
    new.billing_owner_id := case when new.sport_scoring_match_id is not null
      then app_private.stream_billing_owner_for_sport(new.sport_scoring_match_id)
      else app_private.stream_billing_owner(new.match_id) end;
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

-- ---------------------------------------------------------------------------
-- Reports
-- ---------------------------------------------------------------------------

-- Replace the reason check (NOT_CRICKET stays valid for existing reports).
do $$
declare
  found_names text[];
begin
  select array_agg(c.conname order by c.conname) into found_names
  from pg_constraint c
  where c.conrelid = 'public.stream_reports'::regclass and c.contype = 'c'
    and c.conkey = array[(select a.attnum from pg_attribute a
      where a.attrelid = 'public.stream_reports'::regclass and a.attname = 'reason')]::smallint[];
  if coalesce(array_length(found_names, 1), 0) <> 1 then
    raise exception 'Expected one check constraint on stream_reports.reason, found %', coalesce(found_names::text, 'none');
  end if;
  execute format('alter table public.stream_reports drop constraint %I', found_names[1]);
end;
$$;

alter table public.stream_reports
  add constraint stream_reports_reason_allowed
    check (reason in ('INAPPROPRIATE', 'NOT_CRICKET', 'NOT_THIS_MATCH', 'PRIVACY', 'COPYRIGHT', 'OTHER'));

-- A report may be filed only by someone who can see the stream.
create or replace function app_private.can_report_match_stream(p_stream_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and exists (
    select 1 from public.match_streams s
    where s.id = p_stream_id and case when s.match_id is not null
      then app_private.can_view_match_stream(s.match_id, s.visibility)
      else app_private.can_view_sport_match_stream(s.sport_scoring_match_id, s.visibility) end
  )
$$;
revoke all on function app_private.can_report_match_stream(uuid) from public, anon, authenticated;
grant execute on function app_private.can_report_match_stream(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Ops view: left joins so sport streams appear; new columns at the end.
-- ---------------------------------------------------------------------------

create or replace view app_private.stream_ops as
select
  s.id as stream_id,
  s.match_id,
  m.tournament_id,
  coalesce(m.status::text, ssm.status) as match_status,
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
  s.last_error_at,
  s.sport,
  s.sport_scoring_match_id,
  ssm.competition_id as sport_competition_id,
  case when ssm.id is null then null else (
    select coalesce(string_agg(p.display_name_snapshot, ' / ' order by p.player_order) filter (where p.side = 0), 'Side A')
      || ' vs '
      || coalesce(string_agg(p.display_name_snapshot, ' / ' order by p.player_order) filter (where p.side = 1), 'Side B')
    from public.sport_scoring_match_players p where p.scoring_match_id = ssm.id
  ) end as sport_match_label
from public.match_streams s
left join public.matches m on m.id = s.match_id
left join public.sport_scoring_matches ssm on ssm.id = s.sport_scoring_match_id
where s.status in ('CREATED', 'LIVE', 'RECONNECTING');
revoke all on app_private.stream_ops from public, anon, authenticated;
grant select on app_private.stream_ops to service_role;

-- Stage 1 fix (tester finding): app_private.stream_ops calls these for its
-- usage columns, but service_role could not execute them, so `select *` from
-- the ops view failed for operators.
grant execute on function app_private.stream_allowance_minutes(uuid), app_private.stream_minutes_used(uuid, timestamptz)
  to service_role;
