-- One completed account has verified email and phone identities. Contact data
-- never grants sign-in rights; existing completed profiles remain usable.
alter function app_private.complete_my_account_details(text,text,text,text[],text,integer,text,text,text)
  rename to complete_my_account_details_records;
revoke all on function app_private.complete_my_account_details_records(text,text,text,text[],text,integer,text,text,text)
  from public,anon,authenticated;

create function app_private.complete_my_account_details(
  p_display_name text,p_contact_email text,p_contact_phone text,
  p_sport_codes text[],p_primary_sport_code text,p_age integer default null,
  p_country_code text default null,p_state_name text default null,p_city text default null
) returns void language plpgsql security definer set search_path='' as $$
declare account uuid := (select auth.uid());
begin
  if account is null then raise exception 'Sign in before completing your profile'; end if;
  if not exists(select 1 from public.account_details where account_id=account and completed_at is not null) then
    if not exists(
      select 1 from auth.users u where u.id=account
        and u.email_confirmed_at is not null and nullif(u.email,'') is not null
        and u.phone_confirmed_at is not null and nullif(u.phone,'') is not null
        and lower(u.email)=lower(trim(p_contact_email))
        and ltrim(u.phone,'+')=ltrim(p_contact_phone,'+')
    ) then raise exception 'Verify your sign-in email and phone before completing your account'; end if;
  end if;
  perform app_private.complete_my_account_details_records(p_display_name,p_contact_email,p_contact_phone,
    p_sport_codes,p_primary_sport_code,p_age,p_country_code,p_state_name,p_city);
end $$;
revoke all on function app_private.complete_my_account_details(text,text,text,text[],text,integer,text,text,text)
  from public,anon;
grant execute on function app_private.complete_my_account_details(text,text,text,text[],text,integer,text,text,text)
  to authenticated;

-- Auth hook (enable alongside the frontend release): reject independent phone
-- signup and steer owners of an existing verified phone back to their account.
-- Metadata is only a signup input to reject duplicates, never proof of identity.
create function app_private.guard_sportstage_signup(event jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare phone_value text;
begin
  if nullif(trim(event->'user'->>'email'),'') is null then
    return jsonb_build_object('error',jsonb_build_object('http_code',400,'message','Create your SportStage account with email first, then verify your phone.'));
  end if;
  phone_value := coalesce(nullif(event->'user'->>'phone',''),event->'user'->'user_metadata'->>'mobile_e164');
  if phone_value is not null and exists(
    select 1 from auth.users u where u.phone_confirmed_at is not null
      and nullif(u.phone,'') is not null and ltrim(u.phone,'+')=ltrim(phone_value,'+')
  ) then
    return jsonb_build_object('error',jsonb_build_object('http_code',409,'message','This phone is already linked. Sign in to your existing SportStage account to add an email.'));
  end if;
  return '{}'::jsonb;
end $$;
revoke all on function app_private.guard_sportstage_signup(jsonb) from public,anon,authenticated;
grant usage on schema app_private to supabase_auth_admin;
grant execute on function app_private.guard_sportstage_signup(jsonb) to supabase_auth_admin;
notify pgrst,'reload schema';
