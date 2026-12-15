-- Cricket scoring hand-over between devices.
--
-- One device at a time holds a match's scoring lease (2 minutes, renewed by
-- every command and by the scoring screen's heartbeat). This migration adds:
--   * release_scoring_lease: the holder frees the match when it leaves scoring;
--   * take_over_scoring_lease: a scorer or organiser moves scoring to their
--     device at once, with an audit entry;
--   * superseded devices: a device that lost the lease (taken over, or expired
--     and claimed by another device) cannot quietly reclaim it and upload a
--     stale offline queue. It gets 'Scoring moved to another device' and must
--     take over explicitly, which makes the app discard its stale queue and
--     reload the match from the server;
--   * the same holder keeps its lease token when it renews, so a heartbeat
--     never invalidates the token of an upload in flight;
--   * machine-readable refusals (hint SCORING_HELD / SCORING_MOVED, JSON
--     detail) so the app can show who holds the match and when it frees up.
-- Direct client writes to scoring_leases are removed: every change goes
-- through these functions (all writers are security definer).

alter table public.scoring_leases
  add column superseded_device_ids text[] not null default '{}',
  add column taken_over_at timestamptz,
  add column taken_over_by uuid references public.profiles (id) on delete set null;

drop policy if exists "scoring_leases_write_tournament_staff" on public.scoring_leases;
revoke insert, update, delete on public.scoring_leases from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Shared checks and refusals
-- ---------------------------------------------------------------------------

create function app_private.assert_can_hold_scoring_lease(p_match_id uuid, p_device_id text)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null then raise exception 'Authentication is required'; end if;
  if nullif(trim(p_device_id), '') is null then raise exception 'Device ID is required'; end if;
  if not app_private.can_manage_match(p_match_id) or not exists (
    select 1 from public.matches m
    where m.id = p_match_id and m.status in ('IN_PROGRESS', 'INNINGS_BREAK', 'FOLLOW_ON_DECISION')
  ) then
    raise exception 'You are not authorised to score this match';
  end if;
end
$$;

create function app_private.scoring_lease_detail(p_lease public.scoring_leases)
returns text language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'holderName', (select p.display_name from public.profiles p where p.id = p_lease.account_id),
    'sameAccount', p_lease.account_id = (select auth.uid()),
    'expiresAt', p_lease.expires_at,
    'lastActiveAt', p_lease.updated_at,
    'takenOverAt', p_lease.taken_over_at
  )::text
$$;

-- Devices that lost the lease, newest last, capped at 20; never the holder.
create function app_private.next_superseded_devices(p_current text[], p_previous_device text, p_new_device text)
returns text[] language sql immutable set search_path = '' as $$
  with combined as (
    select array_remove(
      coalesce(p_current, '{}') || case
        when p_previous_device is not null and p_previous_device is distinct from p_new_device
          then array[p_previous_device] else '{}'::text[] end,
      p_new_device) as devices
  )
  select coalesce(devices[greatest(1, coalesce(array_length(devices, 1), 0) - 19):], '{}') from combined
$$;

-- ---------------------------------------------------------------------------
-- Acquire (replaces the version from 20260813113000_add_standalone_matches)
-- ---------------------------------------------------------------------------

create or replace function app_private.acquire_scoring_lease(p_match_id uuid, p_device_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  lease public.scoring_leases%rowtype;
  caller uuid := (select auth.uid());
  device text := trim(p_device_id);
  new_expiry timestamptz := now() + interval '2 minutes';
begin
  perform app_private.assert_can_hold_scoring_lease(p_match_id, p_device_id);

  select * into lease from public.scoring_leases where match_id = p_match_id for update;
  if found then
    if device = any(lease.superseded_device_ids) and lease.device_id is distinct from device then
      raise exception using message = 'Scoring moved to another device',
        hint = 'SCORING_MOVED', detail = app_private.scoring_lease_detail(lease);
    end if;
    if lease.account_id = caller and lease.device_id = device then
      -- Same holder: renew and keep the token (uploads in flight stay valid).
      update public.scoring_leases set expires_at = new_expiry, updated_at = now()
      where match_id = p_match_id;
      return jsonb_build_object('lease_token', lease.lease_token, 'expires_at', new_expiry);
    end if;
    if lease.expires_at > now() then
      raise exception using message = 'Another scorer currently holds this match',
        hint = 'SCORING_HELD', detail = app_private.scoring_lease_detail(lease);
    end if;
    -- Expired lease of another device: claim it; that device is now superseded.
    update public.scoring_leases set
      account_id = caller, device_id = device, lease_token = gen_random_uuid()::text,
      expires_at = new_expiry, updated_at = now(), taken_over_at = null, taken_over_by = null,
      superseded_device_ids = app_private.next_superseded_devices(lease.superseded_device_ids, lease.device_id, device)
    where match_id = p_match_id
    returning * into lease;
    return jsonb_build_object('lease_token', lease.lease_token, 'expires_at', lease.expires_at);
  end if;

  insert into public.scoring_leases (match_id, account_id, lease_token, device_id, expires_at, updated_at)
  values (p_match_id, caller, gen_random_uuid()::text, device, new_expiry, now())
  returning * into lease;
  return jsonb_build_object('lease_token', lease.lease_token, 'expires_at', lease.expires_at);
end
$$;

-- ---------------------------------------------------------------------------
-- Take over and release
-- ---------------------------------------------------------------------------

create function app_private.take_over_scoring_lease(p_match_id uuid, p_device_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  lease public.scoring_leases%rowtype;
  caller uuid := (select auth.uid());
  device text := trim(p_device_id);
  previous_name text;
  previous_account uuid;
  was_active boolean := false;
begin
  perform app_private.assert_can_hold_scoring_lease(p_match_id, p_device_id);

  select * into lease from public.scoring_leases where match_id = p_match_id for update;
  if not found then
    insert into public.scoring_leases (match_id, account_id, lease_token, device_id, expires_at, updated_at)
    values (p_match_id, caller, gen_random_uuid()::text, device, now() + interval '2 minutes', now())
    returning * into lease;
    return jsonb_build_object('lease_token', lease.lease_token, 'expires_at', lease.expires_at,
      'previous_holder_name', null, 'was_active', false);
  end if;

  if lease.account_id = caller and lease.device_id = device then
    update public.scoring_leases set expires_at = now() + interval '2 minutes', updated_at = now(),
      superseded_device_ids = array_remove(superseded_device_ids, device)
    where match_id = p_match_id returning * into lease;
    return jsonb_build_object('lease_token', lease.lease_token, 'expires_at', lease.expires_at,
      'previous_holder_name', null, 'was_active', false);
  end if;

  was_active := lease.expires_at > now();
  previous_account := lease.account_id;
  select p.display_name into previous_name from public.profiles p where p.id = lease.account_id;
  update public.scoring_leases set
    account_id = caller, device_id = device, lease_token = gen_random_uuid()::text,
    expires_at = now() + interval '2 minutes', updated_at = now(),
    taken_over_at = case when was_active then now() end,
    taken_over_by = case when was_active then caller end,
    superseded_device_ids = app_private.next_superseded_devices(lease.superseded_device_ids, lease.device_id, device)
  where match_id = p_match_id
  returning * into lease;

  insert into public.audit_logs (actor_id, entity_type, entity_id, action, details)
  values (caller, 'match', p_match_id, 'SCORING_TAKEN_OVER',
    jsonb_build_object('previous_account_id', previous_account, 'was_active', was_active));

  return jsonb_build_object('lease_token', lease.lease_token, 'expires_at', lease.expires_at,
    'previous_holder_name', previous_name, 'was_active', was_active);
end
$$;

-- The holder frees the match (it left the scoring screen with nothing unsent).
-- The row stays, so superseded devices are still remembered.
create function app_private.release_scoring_lease(p_match_id uuid, p_lease_token text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null then raise exception 'Authentication is required'; end if;
  update public.scoring_leases set expires_at = least(expires_at, now()), updated_at = now()
  where match_id = p_match_id and lease_token = p_lease_token and account_id = (select auth.uid());
  return found;
end
$$;

-- ---------------------------------------------------------------------------
-- Public RPC wrappers and grants
-- ---------------------------------------------------------------------------

create function public.take_over_scoring_lease(p_match_id uuid, p_device_id text)
returns jsonb language sql security invoker set search_path = '' as $$
  select app_private.take_over_scoring_lease(p_match_id, p_device_id)
$$;

create function public.release_scoring_lease(p_match_id uuid, p_lease_token text)
returns boolean language sql security invoker set search_path = '' as $$
  select app_private.release_scoring_lease(p_match_id, p_lease_token)
$$;

revoke all on function
  app_private.assert_can_hold_scoring_lease(uuid, text),
  app_private.scoring_lease_detail(public.scoring_leases),
  app_private.next_superseded_devices(text[], text, text)
from public, anon, authenticated;

revoke all on function
  app_private.take_over_scoring_lease(uuid, text), app_private.release_scoring_lease(uuid, text),
  public.take_over_scoring_lease(uuid, text), public.release_scoring_lease(uuid, text)
from public, anon;
grant execute on function
  app_private.take_over_scoring_lease(uuid, text), app_private.release_scoring_lease(uuid, text),
  public.take_over_scoring_lease(uuid, text), public.release_scoring_lease(uuid, text)
to authenticated;
