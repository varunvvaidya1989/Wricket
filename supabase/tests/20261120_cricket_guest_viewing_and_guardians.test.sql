begin;

create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(18);

insert into auth.users (id) values
  ('d1965827-fbb6-4ce4-876b-65704d2131d0'),
  ('d1965827-fbb6-4ce4-876b-65704d2131d1');
insert into public.profiles (id, display_name) values
  ('d1965827-fbb6-4ce4-876b-65704d2131d0', 'Tournament owner'),
  ('d1965827-fbb6-4ce4-876b-65704d2131d1', 'Guardian account');
insert into public.tournaments (id, name, format, start_date, visibility, created_by) values
  ('d1965827-fbb6-4ce4-876b-65704d2131d2', 'Guest viewing test', 'T20', current_date, 'PUBLIC', 'd1965827-fbb6-4ce4-876b-65704d2131d0');
insert into public.teams (tournament_id, name, short_name, color_hex)
  values ('d1965827-fbb6-4ce4-876b-65704d2131d2', 'Example Team', 'ET', '#000000');
insert into public.players (id, display_name) values
  ('d1965827-fbb6-4ce4-876b-65704d2131d3', 'Example player A'),
  ('d1965827-fbb6-4ce4-876b-65704d2131d4', 'Example player B'),
  ('d1965827-fbb6-4ce4-876b-65704d2131d5', 'Example player C'),
  ('d1965827-fbb6-4ce4-876b-65704d2131d6', 'Example player D');

set local role anon;
select is(public.get_guest_cricket_tournament('d1965827-fbb6-4ce4-876b-65704d2131d2'),
  null::jsonb, 'publishing for discovery leaves guest viewing private');
select is(public.get_guest_cricket_tournament_workspace('d1965827-fbb6-4ce4-876b-65704d2131d2'),
  null::jsonb, 'the full guest workspace requires public guest viewing');
select is(public.get_guest_cricket_tournament_statistics('d1965827-fbb6-4ce4-876b-65704d2131d2'),
  null::jsonb, 'the full guest statistics require public guest viewing');
select is((select count(id) from public.tournaments where id='d1965827-fbb6-4ce4-876b-65704d2131d2'),
  0::bigint, 'signed-out direct reads respect private guest viewing');
select is((select count(*) from public.search_guest_cricket_tournaments('Guest viewing test')),
  0::bigint, 'guest search excludes tournaments with private guest viewing');
select ok(not has_function_privilege('anon', 'public.set_cricket_tournament_guest_viewing(uuid,boolean)', 'EXECUTE'),
  'signed-out viewers cannot toggle guest viewing');
reset role;

set local role authenticated;
select set_config('request.jwt.claim.sub', 'd1965827-fbb6-4ce4-876b-65704d2131d1', true);
select is(public.set_cricket_tournament_guest_viewing('d1965827-fbb6-4ce4-876b-65704d2131d2', true),
  null::boolean, 'a signed-in non-owner cannot publish guest viewing');
select set_config('request.jwt.claim.sub', 'd1965827-fbb6-4ce4-876b-65704d2131d0', true);
select is(public.set_cricket_tournament_guest_viewing('d1965827-fbb6-4ce4-876b-65704d2131d2', true),
  true, 'the owner can publish guest viewing');
reset role;

set local role anon;
select is(public.get_guest_cricket_tournament('d1965827-fbb6-4ce4-876b-65704d2131d2')->'teams',
  '["Example Team"]'::jsonb, 'signed-out viewers can see public teams');
select is(public.get_guest_cricket_tournament_workspace('d1965827-fbb6-4ce4-876b-65704d2131d2') #>> '{teams,0,name}',
  'Example Team', 'the public workspace includes the tournament team directory');
select ok(not ((public.get_guest_cricket_tournament_workspace('d1965827-fbb6-4ce4-876b-65704d2131d2')->'tournament')
  ?| array['created_by','organizerPhone','organizerProfileId']), 'the guest workspace omits private organizer fields');
select is((select name from public.search_guest_cricket_tournaments('  GUEST viewing test ') where id='d1965827-fbb6-4ce4-876b-65704d2131d2'),
  'Guest viewing test', 'guest search finds a published tournament by name');
select is((select count(*) from public.search_guest_cricket_tournaments('%') where id='d1965827-fbb6-4ce4-876b-65704d2131d2'),
  0::bigint, 'guest search treats percent signs as literal text');
select ok(not has_table_privilege('anon', 'public.tournament_player_registrations', 'SELECT'),
  'applications remain private when guest viewing is public');
reset role;

set local role authenticated;
select is(public.set_cricket_tournament_guest_viewing('d1965827-fbb6-4ce4-876b-65704d2131d2', false),
  false, 'the owner can restore private guest viewing');
reset role;
set local role anon;
select is(public.get_guest_cricket_tournament('d1965827-fbb6-4ce4-876b-65704d2131d2'),
  null::jsonb, 'the existing share link stops returning guest data');
reset role;

insert into public.tournament_player_registrations
  (tournament_id, account_id, player_id, playing_role, contact_phone, payment_status, payment_required, guardian_managed)
select 'd1965827-fbb6-4ce4-876b-65704d2131d2', 'd1965827-fbb6-4ce4-876b-65704d2131d1', player.id,
  'AR', '+12025550123', 'NOT_REQUIRED', false, player.id <> 'd1965827-fbb6-4ce4-876b-65704d2131d5'
from public.players player where player.id in ('d1965827-fbb6-4ce4-876b-65704d2131d3',
  'd1965827-fbb6-4ce4-876b-65704d2131d4', 'd1965827-fbb6-4ce4-876b-65704d2131d5');
select throws_ok($$
  insert into public.tournament_player_registrations
    (tournament_id, account_id, player_id, playing_role, contact_phone, payment_status, payment_required)
  values ('d1965827-fbb6-4ce4-876b-65704d2131d2', 'd1965827-fbb6-4ce4-876b-65704d2131d1',
    'd1965827-fbb6-4ce4-876b-65704d2131d6', 'AR', '+12025550123', 'NOT_REQUIRED', false)
$$, '23505', null, 'a second self-service application is still rejected');

set local role authenticated;
select set_config('request.jwt.claim.sub', 'd1965827-fbb6-4ce4-876b-65704d2131d1', true);
select is((select count(*) from public.tournament_player_registrations where tournament_id='d1965827-fbb6-4ce4-876b-65704d2131d2'),
  3::bigint, 'the guardian can read each of their applications');
reset role;

select * from finish();
rollback;
