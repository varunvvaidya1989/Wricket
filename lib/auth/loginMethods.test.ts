import type { SupabaseClient, User } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { hasMatchingLoginEmail, requestLoginEmail, requestLoginPhone, verifiedLoginEmail, verifiedLoginPhone, verifyLoginPhone } from './loginMethods';

const accountId = 'account-one';
const user = (fields: Partial<User> = {}): User => ({ id: accountId, ...fields }) as User;
const confirmed = { email: 'player@example.test', email_confirmed_at: '2026-11-19', phone: '919876543210', phone_confirmed_at: '2026-11-19' };
function fixture(initial = user(), verified = user(confirmed)) {
  const auth = {
    getUser: vi.fn(async () => ({ data: { user: initial }, error: null })),
    updateUser: vi.fn(async () => ({ data: { user: initial }, error: null as object | null })),
    verifyOtp: vi.fn(async () => ({ data: { user: verified }, error: null as object | null })),
    signInWithOtp: vi.fn(), signUp: vi.fn(),
  };
  return { auth, client: { auth } as unknown as SupabaseClient };
}

describe('verified email and phone on one account', () => {
  it('uses confirmed Auth identities and ignores editable metadata/contact claims', () => {
    expect(verifiedLoginPhone(user({ phone: confirmed.phone }))).toBeUndefined();
    expect(verifiedLoginEmail(user({ email: confirmed.email }))).toBeUndefined();
    expect(hasMatchingLoginEmail(user({ user_metadata: confirmed }), confirmed.email)).toBe(false);
    expect(hasMatchingLoginEmail(user({ email: confirmed.email, email_confirmed_at: confirmed.email_confirmed_at }), ' PLAYER@example.test ')).toBe(true);
    expect(hasMatchingLoginEmail(user(confirmed), 'other@example.test')).toBe(false);
  });
  it('requests phone linking through the authenticated user update without creating an account', async () => {
    const f = fixture();
    expect(await requestLoginPhone(f.client, accountId, '+91 98765 43210')).toBe('+919876543210');
    expect(f.auth.updateUser).toHaveBeenCalledExactlyOnceWith({ phone: '+919876543210' });
    expect(f.auth.signInWithOtp).not.toHaveBeenCalled();
    expect(f.auth.signUp).not.toHaveBeenCalled();
  });
  it('does not overwrite a verified phone identity', async () => {
    const f = fixture(user(confirmed));
    await expect(requestLoginPhone(f.client, accountId, '+919876543211')).rejects.toThrow('already linked');
    expect(f.auth.updateUser).not.toHaveBeenCalled();
  });
  it('requires the same authenticated account before requesting or verifying a phone', async () => {
    const f = fixture(user({ id: 'other' }));
    await expect(requestLoginPhone(f.client, accountId, '+919876543210')).rejects.toThrow('account changed');
    await expect(verifyLoginPhone(f.client, accountId, '+919876543210', '123456')).rejects.toThrow('account changed');
    expect(f.auth.updateUser).not.toHaveBeenCalled(); expect(f.auth.verifyOtp).not.toHaveBeenCalled();
  });
  it('verifies phone_change codes and preserves the original account ID', async () => {
    const f = fixture();
    await verifyLoginPhone(f.client, accountId, '+919876543210', ' 123456 ');
    expect(f.auth.verifyOtp).toHaveBeenCalledExactlyOnceWith({ phone: '+919876543210', token: '123456', type: 'phone_change' });
  });
  it('does not send malformed codes or unsupported phone routes', async () => {
    const f = fixture();
    await expect(verifyLoginPhone(f.client, accountId, '+919876543210', '123')).rejects.toThrow('six-digit');
    await expect(requestLoginPhone(f.client, accountId, '+14155552671')).rejects.toThrow('Indian');
    expect(f.auth.getUser).not.toHaveBeenCalled(); expect(f.auth.verifyOtp).not.toHaveBeenCalled();
  });
  it.each([user({ ...confirmed, id: 'other' }), user({ ...confirmed, phone: '919876543211' }), user({ phone: confirmed.phone })])('rejects an unexpected verification result', async verified => {
    const f = fixture(user(), verified);
    await expect(verifyLoginPhone(f.client, accountId, '+919876543210', '123456')).rejects.toThrow('did not link');
  });
  it('propagates identity collisions without attempting a merge or retry', async () => {
    const f = fixture(); const error = { code: 'phone_exists' };
    f.auth.updateUser.mockResolvedValueOnce({ data: { user: user() }, error });
    await expect(requestLoginPhone(f.client, accountId, '+919876543210')).rejects.toBe(error);
    expect(f.auth.updateUser).toHaveBeenCalledTimes(1); expect(f.auth.signUp).not.toHaveBeenCalled();
  });
  it('adds an email by confirmation on the existing phone account', async () => {
    const f = fixture(user({ phone: confirmed.phone, phone_confirmed_at: confirmed.phone_confirmed_at }));
    await requestLoginEmail(f.client, accountId, ' PLAYER@example.test ', 'https://example.test/account');
    expect(f.auth.updateUser).toHaveBeenCalledExactlyOnceWith({ email: confirmed.email }, { emailRedirectTo: 'https://example.test/account' });
    expect(f.auth.signUp).not.toHaveBeenCalled();
  });
  it('does not overwrite an existing confirmed email or send invalid email input', async () => {
    const f = fixture(user(confirmed));
    await expect(requestLoginEmail(f.client, accountId, 'other@example.test', 'https://example.test')).rejects.toThrow('already linked');
    await expect(requestLoginEmail(f.client, accountId, 'invalid', 'https://example.test')).rejects.toThrow('valid email');
    expect(f.auth.updateUser).not.toHaveBeenCalled();
  });
});
