-- A verified email is enough to finish email-first setup. A contact phone
-- saved here never becomes a sign-in identity.
create or replace function app_private.complete_my_account_details(
  p_display_name text,p_contact_email text,p_contact_phone text,
  p_sport_codes text[],p_primary_sport_code text,p_age integer default null,
  p_country_code text default null,p_state_name text default null,p_city text default null
) returns void language plpgsql security definer set search_path='' as $$
declare account uuid := (select auth.uid());
begin
  if account is null then raise exception 'Sign in before completing your profile'; end if;
  if not exists(select 1 from public.account_details where account_id=account and completed_at is not null)
    and not exists(
      select 1 from auth.users u where u.id=account
        and u.email_confirmed_at is not null and nullif(u.email,'') is not null
        and lower(u.email)=lower(trim(p_contact_email))
    ) then
    raise exception 'Verify your sign-in email before completing your account';
  end if;
  perform app_private.complete_my_account_details_records(p_display_name,p_contact_email,p_contact_phone,
    p_sport_codes,p_primary_sport_code,p_age,p_country_code,p_state_name,p_city);
end $$;
