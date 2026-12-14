-- Self-service remains one application per account. An organiser's import can
-- register distinct children under a shared guardian account.
alter table public.tournament_player_registrations
  add column guardian_managed boolean not null default false,
  drop constraint tournament_player_registrations_tournament_id_account_id_key,
  add constraint tournament_registration_unique_player unique (tournament_id, player_id);

create unique index tournament_registration_unique_self_application
  on public.tournament_player_registrations(tournament_id, account_id)
  where not guardian_managed;
