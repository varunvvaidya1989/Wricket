-- Derive participation from current records so existing approvals work too,
-- without creating staff memberships or requiring players to follow manually.
create or replace function app_private.list_relevant_tournament_ids()
returns table (tournament_id uuid, eligibility_reason text)
language sql stable security definer set search_path = ''
as $$
  with account as (select auth.uid() as id), eligible as (
    select tournament.id as tournament_id, 0 as priority
    from public.tournaments tournament, account
    where account.id is not null and tournament.created_by = account.id
    union all
    select team.tournament_id, 1
    from public.teams team
    join public.team_account_members member on member.team_id = team.id
    join account on account.id = member.account_id
    where team.tournament_id is not null and member.status = 'ACTIVE'
    union all
    select team.tournament_id, 1
    from public.teams team
    join public.team_players roster on roster.team_id = team.id
    join public.players player on player.id = roster.player_id
    join account on account.id = player.profile_id
    where team.tournament_id is not null
    union all
    select member.tournament_id, 2
    from public.tournament_members member
    join account on account.id = member.account_id
    where member.status = 'ACTIVE'
    union all
    select registration.tournament_id, 2
    from public.tournament_player_registrations registration
    join account on account.id = registration.account_id
    where registration.status = 'APPROVED'
    union all
    select follow.tournament_id, 3
    from public.tournament_follows follow
    join account on account.id = follow.account_id
    where follow.status = 'ACTIVE'
  )
  select eligible.tournament_id,
    case min(eligible.priority)
      when 0 then 'OWNER'
      when 1 then 'MY_TEAM'
      when 2 then 'TOURNAMENT_MEMBER'
      else 'FOLLOWING'
    end
  from eligible
  group by eligible.tournament_id
$$;

revoke all on function app_private.list_relevant_tournament_ids() from public, anon;
grant execute on function app_private.list_relevant_tournament_ids() to authenticated;
