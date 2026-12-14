create function app_private.search_guest_cricket_tournaments(p_query text)
returns table(id uuid, name text, location text)
language sql stable security definer set search_path = '' as $$
  select t.id, t.name, t.location
  from public.tournaments t
  cross join (select lower(left(trim(coalesce(p_query, '')), 120)) as needle) q
  where t.guest_viewing
    and (q.needle = '' or strpos(lower(t.name), q.needle) > 0
      or strpos(lower(coalesce(t.location, '')), q.needle) > 0)
  order by t.start_date desc, t.id
  limit 20;
$$;

create function public.search_guest_cricket_tournaments(p_query text)
returns table(id uuid, name text, location text)
language sql stable security invoker set search_path = ''
begin atomic
  select * from app_private.search_guest_cricket_tournaments(p_query);
end;

revoke all on function app_private.search_guest_cricket_tournaments(text),
  public.search_guest_cricket_tournaments(text) from public, anon, authenticated;
grant execute on function app_private.search_guest_cricket_tournaments(text),
  public.search_guest_cricket_tournaments(text) to anon, authenticated;
