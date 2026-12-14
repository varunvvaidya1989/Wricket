import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let db: PGlite;
const id = '00000000-0000-4000-8000-000000000001';
const email = 'player@example.test';
const migration = readFileSync(new URL('../../supabase/migrations/20261119063439_link_email_and_phone_login.sql', import.meta.url), 'utf8');
const emailSetup = readFileSync(new URL('../../supabase/migrations/20261120140918_allow_email_account_setup_without_phone_otp.sql', import.meta.url), 'utf8');
const complete = `select public.complete_my_account_details('Player',$1,$2,array['CRICKET'],'CRICKET')`;
describe('verified sign-in identities at the onboarding boundary', () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`create role anon; create role authenticated; create role supabase_auth_admin;
      create schema auth; create schema app_private;
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      create table auth.users(id uuid primary key,email text,phone text,email_confirmed_at timestamptz,phone_confirmed_at timestamptz);
      create table public.account_details(account_id uuid primary key,completed_at timestamptz);
      create table public.saved_profiles(account_id uuid);
      grant usage on schema app_private to authenticated;
      create function app_private.complete_my_account_details(text,text,text,text[],text,integer default null,text default null,text default null,text default null)
        returns void language plpgsql security definer as $$ begin insert into public.saved_profiles values(auth.uid()); end $$;
      create function public.complete_my_account_details(p_display_name text,p_contact_email text,p_contact_phone text,p_sport_codes text[],p_primary_sport_code text,p_age integer default null,p_country_code text default null,p_state_name text default null,p_city text default null)
        returns void language sql security invoker as $$ select app_private.complete_my_account_details(p_display_name,p_contact_email,p_contact_phone,p_sport_codes,p_primary_sport_code,p_age,p_country_code,p_state_name,p_city) $$;
    `);
    await db.exec(migration);
    await db.exec(emailSetup);
    await db.query('insert into auth.users values($1,$2,null,null,null)', [id, email]);
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id]);
  });
  afterAll(async () => { await db.close(); });
  it('requires an authenticated account with a confirmed email for initial setup', async () => {
    await expect(db.query(complete, [email, '+919876543210'])).rejects.toThrow('Verify your sign-in email');
    expect((await db.query('select * from saved_profiles')).rows).toEqual([]);
  });
  it('accepts a confirmed email and an unverified contact phone through the original public RPC', async () => {
    await db.exec('update auth.users set email_confirmed_at=now()');
    await db.query(complete, [email, '+919876543210']);
    expect((await db.query('select * from saved_profiles')).rows).toEqual([{ account_id: id }]);
    expect((await db.query('select phone, phone_confirmed_at from auth.users')).rows).toEqual([{ phone: null, phone_confirmed_at: null }]);
    await expect(db.query(complete, ['other@example.test', '+919876543210'])).rejects.toThrow('Verify');
  });
  it('preserves existing completed users when they edit private contact details', async () => {
    await db.query('insert into account_details values($1,now())', [id]);
    await db.query(complete, ['contact@example.test', '+919876543211']);
  });
  it('rejects new phone-only accounts, including old clients requesting automatic signup', async () => {
    const result = await db.query<{ decision: { error: { http_code: number } } }>('select app_private.guard_sportstage_signup($1::jsonb) decision', [JSON.stringify({ user: { phone: '919876543211' } })]);
    expect(result.rows[0].decision.error.http_code).toBe(400);
  });
  it('rejects signup using another account’s verified phone and allows a new email-first signup', async () => {
    await db.exec("update auth.users set phone='919876543210', phone_confirmed_at=now()");
    const check = (phone: string) => db.query<{ decision: Record<string, unknown> }>('select app_private.guard_sportstage_signup($1::jsonb) decision', [JSON.stringify({ user: { email: 'new@example.test', user_metadata: { mobile_e164: phone } } })]);
    expect((await check('+919876543210')).rows[0].decision).toHaveProperty('error');
    expect((await check('+919876543211')).rows[0].decision).toEqual({});
  });
  it('keeps the signup hook and unguarded completion implementation unavailable to clients', async () => {
    const result = await db.query<{ hook: boolean; records: boolean; auth_hook: boolean }>(`select
      has_function_privilege('authenticated','app_private.guard_sportstage_signup(jsonb)','execute') hook,
      has_function_privilege('authenticated','app_private.complete_my_account_details_records(text,text,text,text[],text,integer,text,text,text)','execute') records,
      has_function_privilege('supabase_auth_admin','app_private.guard_sportstage_signup(jsonb)','execute') auth_hook`);
    expect(result.rows[0]).toEqual({ hook: false, records: false, auth_hook: true });
  });
});
