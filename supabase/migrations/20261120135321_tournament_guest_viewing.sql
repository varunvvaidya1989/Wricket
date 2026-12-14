-- Guest access is independent of publishing registration or listing a tournament.
alter table public.tournaments add column guest_viewing boolean not null default false;
grant select (guest_viewing) on public.tournaments to authenticated;

create policy tournaments_guest_viewing_required
on public.tournaments as restrictive for select to anon using (guest_viewing);

create function app_private.get_guest_cricket_tournament(p_tournament_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'name', t.name, 'format', t.format, 'startDate', t.start_date,
    'location', t.location, 'logoUrl', t.logo_url, 'bannerUrl', t.banner_url,
    'teams', coalesce((
      select jsonb_agg(team.name order by team.name, team.id)
      from public.teams team where team.tournament_id = t.id
    ), '[]'::jsonb),
    'matches', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', m.id, 'teamA', a.name, 'teamB', b.name, 'status', m.status,
        'scheduledAt', m.scheduled_at, 'venue', m.venue,
        'runs', s.scoreboard->'total_runs', 'wickets', s.scoreboard->'total_wickets',
        'balls', s.scoreboard->'legal_balls'
      ) order by m.scheduled_at nulls last, m.id)
      from public.matches m
      join public.teams a on a.id = m.team_a_id
      join public.teams b on b.id = m.team_b_id
      left join public.match_snapshots s on s.match_id = m.id
      where m.tournament_id = t.id and m.visibility = 'PUBLIC' and m.status <> 'SETUP'
    ), '[]'::jsonb),
    'fixtures', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'teamA', a.name, 'teamB', b.name, 'status', f.status,
        'stage', stage.stage_order, 'round', f.round, 'scoreA', f.score_a, 'scoreB', f.score_b
      ) order by stage.stage_order, f.round, f.leg, f.id)
      from public.fixture_stages stage
      join public.fixture_matches f on f.stage_id = stage.id
      join public.teams a on a.id = f.team_a_id and a.tournament_id = t.id
      left join public.teams b on b.id = f.team_b_id and b.tournament_id = t.id
      where stage.tournament_id = t.id
    ), '[]'::jsonb)
  )
  from public.tournaments t where t.id = p_tournament_id and t.guest_viewing;
$$;

create function public.get_guest_cricket_tournament(p_tournament_id uuid)
returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select app_private.get_guest_cricket_tournament(p_tournament_id);
end;

revoke all on function app_private.get_guest_cricket_tournament(uuid),
  public.get_guest_cricket_tournament(uuid) from public, anon, authenticated;
grant execute on function app_private.get_guest_cricket_tournament(uuid),
  public.get_guest_cricket_tournament(uuid) to anon, authenticated;

create function public.set_cricket_tournament_guest_viewing(p_tournament_id uuid, p_enabled boolean)
returns boolean language sql security invoker set search_path = ''
begin atomic
  update public.tournaments set guest_viewing = p_enabled
  where id = p_tournament_id and created_by = (select auth.uid())
  returning guest_viewing;
end;

revoke all on function public.set_cricket_tournament_guest_viewing(uuid, boolean) from public, anon, authenticated;
grant execute on function public.set_cricket_tournament_guest_viewing(uuid, boolean) to authenticated;
