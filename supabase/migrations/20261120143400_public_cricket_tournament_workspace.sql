create function app_private.get_guest_cricket_tournament_workspace(p_tournament_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  with tournament as (
    select * from public.tournaments where id=p_tournament_id and guest_viewing
  ), teams as (
    select a.* from public.teams a join tournament t on a.tournament_id=t.id
  ), matches as (
    select m.* from public.matches m join tournament t on m.tournament_id=t.id
    where m.visibility='PUBLIC' and m.status<>'SETUP'
  ), stages as (
    select s.* from public.fixture_stages s join tournament t on s.tournament_id=t.id
  ), fixtures as (
    select f.* from public.fixture_matches f join stages s on f.stage_id=s.id
    where not exists (select 1 from public.matches m where m.fixture_match_id=f.id and m.visibility<>'PUBLIC')
  ), registration as (
    select r.* from public.tournament_registration_settings r join tournament t on r.tournament_id=t.id
    where r.published_at is not null
  )
  select jsonb_build_object(
    'tournament', jsonb_build_object(
      'id',t.id,'name',t.name,'format',t.format,'startDate',coalesce(t.start_at,t.start_date::timestamp at time zone 'UTC'),
      'endDate',t.end_date,'createdAt',t.created_at,'description',t.description,'location',t.location,
      'latitude',t.latitude,'longitude',t.longitude,'socialMediaUrl',t.social_media_url,'logoUrl',t.logo_url,'bannerUrl',t.banner_url,
      'plannedTeamCount',t.planned_team_count,'playersPerTeam',t.players_per_team,'oversPerMatch',t.overs_per_match,
      'pointsWin',t.points_win,'pointsTie',t.points_tie,'pointsLoss',t.points_loss,'pointsNoResult',t.points_no_result,
      'organizerName',coalesce((select p.display_name from public.profiles p where p.id=t.created_by),'Tournament organiser')
    ),
    'teams', coalesce((select jsonb_agg(jsonb_build_object(
      'id',a.id,'name',a.name,'shortName',a.short_name,'colorHex',a.color_hex,'logoUrl',a.logo_url,'createdAt',a.created_at,
      'playerCount',(select count(*) from public.team_players tp where tp.team_id=a.id),
      'players',coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'name',p.display_name) order by lower(p.display_name),p.id)
        from public.team_players tp join public.players p on p.id=tp.player_id where tp.team_id=a.id),'[]'),
      'captain',(select p.display_name from public.team_players tp join public.players p on p.id=tp.player_id where tp.team_id=a.id and tp.is_captain order by p.id limit 1)
    ) order by a.created_at,a.id) from teams a),'[]'),
    'matches', coalesce((select jsonb_agg(jsonb_build_object(
      'id',m.id,'fixture_match_id',m.fixture_match_id,'team_a_id',m.team_a_id,'team_b_id',m.team_b_id,
      'format',m.format,'status',m.status,'scheduled_at',m.scheduled_at,'created_at',m.created_at,'venue',m.venue,
      'result',case when m.result is not null then jsonb_strip_nulls(jsonb_build_object(
        'kind',coalesce(m.result->'kind',m.result->'result_kind'),'winnerTeamId',coalesce(m.result->'winnerTeamId',m.result->'winner_team_id'),
        'margin',m.result->'margin','marginUnit',m.result->'marginUnit')) end,
      'oversPerInnings',m.rules->'oversPerInnings','playersPerSide',m.rules->'playersPerSide'
    ) order by coalesce(m.scheduled_at,m.created_at),m.id) from matches m),'[]'),
    'innings', coalesce((select jsonb_agg(jsonb_build_object(
      'id',i.id,'match_id',i.match_id,'sequence',i.sequence,'batting_team_id',i.batting_team_id,
      'bowling_team_id',i.bowling_team_id,'status',i.status,'target',i.target,'is_follow_on',i.is_follow_on,
      'total_runs',i.total_runs,'total_wickets',i.total_wickets,'total_balls',i.total_balls
    ) order by i.match_id,i.sequence) from public.match_innings i join matches m on i.match_id=m.id),'[]'),
    'snapshots', coalesce((select jsonb_agg(jsonb_build_object('match_id',s.match_id,'scoreboard',jsonb_build_object(
      'total_runs',s.scoreboard->'total_runs','total_wickets',s.scoreboard->'total_wickets','legal_balls',s.scoreboard->'legal_balls'
    ))) from public.match_snapshots s join matches m on m.id=s.match_id),'[]'),
    'stages', coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'type',s.type,'stage_order',s.stage_order,'status',s.status,
      'config',jsonb_strip_nulls(jsonb_build_object('pointsRule',s.config->'pointsRule','tiebreakers',s.config->'tiebreakers')))
      order by s.stage_order) from stages s),'[]'),
    'groups', coalesce((select jsonb_agg(jsonb_build_object('id',g.id,'stage_id',g.stage_id,'name',g.name,'team_ids',g.team_ids)
      order by g.name) from public.fixture_groups g join stages s on s.id=g.stage_id),'[]'),
    'fixtures', coalesce((select jsonb_agg(jsonb_build_object('id',f.id,'stage_id',f.stage_id,'group_id',f.group_id,
      'round_id',f.round_id,'team_a_id',f.team_a_id,'team_b_id',f.team_b_id,'round',f.round,'leg',f.leg,
      'weight',f.weight,'status',f.status,'score_a',f.score_a,'score_b',f.score_b) order by f.round,f.id) from fixtures f),'[]'),
    'bracket', (select jsonb_build_object('id',b.id,'stageId',b.stage_id,'seedingSource',b.seeding_source,
      'bracketSize',b.bracket_size,'byes',b.byes,'rounds',coalesce((
        select jsonb_agg(jsonb_build_object('id',r.round->'id','name',r.round->'name','matches',coalesce((
          select jsonb_agg(jsonb_build_object('id',f.id,'teamA',f.team_a_id,'teamB',f.team_b_id)
            order by item.ord)
          from jsonb_array_elements(r.round->'matches') with ordinality item(match,ord)
          join fixtures f on f.id::text=item.match->>'id'
        ),'[]')) order by r.ord) from jsonb_array_elements(b.rounds) with ordinality r(round,ord)
      ),'[]')) from public.knockout_brackets b join stages s on s.id=b.stage_id and s.type='KNOCKOUT' order by s.stage_order limit 1),
    'sponsors', coalesce((select jsonb_agg(jsonb_build_object(
      'id',s.id,'name',s.name,'label',s.label,'description',s.description,'websiteUrl',coalesce(s.website_url,''),
      'logoPath',s.logo_path,'displayOrder',s.display_order,'isVisible',true,'placements',s.placements,'version',s.version
    ) order by s.display_order,s.created_at,s.id) from public.tournament_sponsors s
      where s.cricket_tournament_id=t.id and s.is_visible and s.placements && array['tournament','share']::text[]),'[]'),
    'directory', (select jsonb_build_object(
      'mode',r.entry_mode,'open',r.registration_open,
      'players',coalesce(case when r.entry_mode='PLAYER_POOL' then (
        select jsonb_agg(jsonb_build_object('id',p.id,'name',p.display_name,'role',a.playing_role,
          'teamNames',case when a_team.id is not null then array[a_team.name] else array[]::text[] end,
          'captain',coalesce(al.captain_label,false),'icon',coalesce(al.icon_label,false)) order by lower(p.display_name),p.id)
        from public.tournament_player_registrations a join public.players p on p.id=a.player_id
        left join public.tournament_player_allocations al on al.registration_id=a.id
        left join teams a_team on a_team.id=al.team_id
        where a.tournament_id=t.id and a.status='APPROVED'
      ) else (
        select jsonb_agg(jsonb_build_object('id',roster.id,'name',roster.display_name,'role',roster.role,'teamNames',roster.team_names)
          order by lower(roster.display_name),roster.id)
        from (select p.id,p.display_name,coalesce(p.role,'AR') role,array_agg(distinct a.name order by a.name) team_names
          from teams a join public.team_players tp on tp.team_id=a.id join public.players p on p.id=tp.player_id
          group by p.id,p.display_name,p.role) roster
      ) end,'[]')
    ) from registration r)
  ) from tournament t;
$$;

create function app_private.get_guest_cricket_tournament_statistics(p_tournament_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  with allowed as (
    select id from public.tournaments where id=p_tournament_id and guest_viewing
  ), matches as (
    select m.id from public.matches m join allowed t on t.id=m.tournament_id
    where m.visibility='PUBLIC' and m.status='COMPLETED'
      and coalesce(m.result->>'kind',m.result->>'result_kind','') not in ('CANCELLED','NO_RESULT')
  ), balls as (
    select e.id,e.match_id,e.sequence,jsonb_strip_nulls(jsonb_build_object(
      'striker_id',e.payload->'striker_id','bowler_id',e.payload->'bowler_id','out_player_id',e.payload->'out_player_id',
      'fielder_id',e.payload->'fielder_id','innings_id',e.payload->'innings_id','runs_bat',e.payload->'runs_bat',
      'runs_extra',e.payload->'runs_extra','extra_kind',e.payload->'extra_kind','is_legal',e.payload->'is_legal',
      'is_wicket',e.payload->'is_wicket','dismissal_kind',e.payload->'dismissal_kind')) payload
    from public.match_events e join matches m on m.id=e.match_id
    where e.kind='BALL_RECORDED' and not exists (
      select 1 from public.match_events correction where correction.match_id=e.match_id and correction.kind='BALL_CORRECTED'
        and correction.payload->>'target_client_event_id'=coalesce(e.client_event_id,e.id::text)
    )
  )
  select jsonb_build_object(
    'events',coalesce((select jsonb_agg(jsonb_build_object('id',b.id,'match_id',b.match_id,'sequence',b.sequence,
      'kind','BALL_RECORDED','payload',b.payload)) from balls b),'[]'),
    'names',coalesce((select jsonb_object_agg(p.id,p.display_name) from public.players p where p.id::text in (
      select unnest(array[b.payload->>'striker_id',b.payload->>'bowler_id',b.payload->>'out_player_id',b.payload->>'fielder_id']) from balls b
    )),'{}'),
    'mvp',coalesce((select jsonb_agg(jsonb_build_object(
      'match_id',r.match_id,'player_id',r.player_id,'team_id',r.team_id,'algorithm_version',r.algorithm_version,
      'batting_points',r.batting_points,'bowling_points',r.bowling_points,'fielding_points',r.fielding_points,'total_points',r.total_points,
      'rank',r.rank,'is_player_of_match',r.is_player_of_match,'is_fighter_of_match',r.is_fighter_of_match,
      'batting_breakdown',jsonb_build_object('runs',r.batting_breakdown->'runs'),
      'bowling_breakdown',jsonb_build_object('wickets',r.bowling_breakdown->'wickets'),
      'fielding_breakdown',jsonb_build_object('catches',r.fielding_breakdown->'catches','stumpings',r.fielding_breakdown->'stumpings',
        'directHitRunOuts',r.fielding_breakdown->'directHitRunOuts','assistedRunOuts',r.fielding_breakdown->'assistedRunOuts'),
      'players',jsonb_build_object('display_name',p.display_name),'teams',jsonb_build_object('name',team.name)
    )) from public.match_mvp_results r join matches m on m.id=r.match_id join public.players p on p.id=r.player_id
      join public.teams team on team.id=r.team_id where r.algorithm_version='wricket-mvp-v1'),'[]')
  ) from allowed;
$$;

create function public.get_guest_cricket_tournament_workspace(p_tournament_id uuid)
returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select app_private.get_guest_cricket_tournament_workspace(p_tournament_id);
end;

create function public.get_guest_cricket_tournament_statistics(p_tournament_id uuid)
returns jsonb language sql stable security invoker set search_path = ''
begin atomic
  select app_private.get_guest_cricket_tournament_statistics(p_tournament_id);
end;

revoke all on function app_private.get_guest_cricket_tournament_workspace(uuid), public.get_guest_cricket_tournament_workspace(uuid),
  app_private.get_guest_cricket_tournament_statistics(uuid), public.get_guest_cricket_tournament_statistics(uuid) from public, anon, authenticated;
grant execute on function app_private.get_guest_cricket_tournament_workspace(uuid), public.get_guest_cricket_tournament_workspace(uuid),
  app_private.get_guest_cricket_tournament_statistics(uuid), public.get_guest_cricket_tournament_statistics(uuid) to anon, authenticated;

create function app_private.is_guest_cricket_sponsor_logo(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.tournament_sponsors s
    join public.tournaments t on t.id=s.cricket_tournament_id and t.guest_viewing
    where s.logo_path=p_path and s.is_visible and s.placements && array['tournament','share']::text[]);
$$;
revoke all on function app_private.is_guest_cricket_sponsor_logo(text) from public, anon, authenticated;
grant execute on function app_private.is_guest_cricket_sponsor_logo(text) to anon;

create policy guest_cricket_sponsor_logo on storage.objects for select to anon using (
  bucket_id='sponsor-logos' and app_private.is_guest_cricket_sponsor_logo(name)
);
