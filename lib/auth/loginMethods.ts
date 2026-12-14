import type { SupabaseClient, User } from '@supabase/supabase-js';
import { phoneOtpNumber } from './phoneOtp';

export function verifiedLoginEmail(user: User | undefined): string | undefined {
  return user?.email && user.email_confirmed_at ? user.email.trim().toLowerCase() : undefined;
}

export function verifiedLoginPhone(user: User | undefined): string | undefined {
  return user?.phone && user.phone_confirmed_at ? `+${user.phone.replace(/^\+/, '')}` : undefined;
}

export function hasMatchingLoginEmail(user: User | undefined, email: string): boolean {
  return verifiedLoginEmail(user) === email.trim().toLowerCase();
}

async function currentUser(client: SupabaseClient, accountId: string): Promise<User> {
  const { data, error } = await client.auth.getUser();
  if (error) throw error;
  if (!data.user || data.user.id !== accountId) throw new Error('Your account changed. Reopen sign-in methods and try again.');
  return data.user;
}

export async function requestLoginPhone(client: SupabaseClient, accountId: string, value: string): Promise<string> {
  const phone = phoneOtpNumber(value);
  const user = await currentUser(client, accountId);
  const linked = verifiedLoginPhone(user);
  if (linked) throw new Error(linked === phone ? 'This phone is already verified for your account.' : 'A phone is already linked. Contact support to change your sign-in number.');
  const { error } = await client.auth.updateUser({ phone });
  if (error) throw error;
  return phone;
}

export async function verifyLoginPhone(client: SupabaseClient, accountId: string, phone: string, code: string): Promise<void> {
  const normalized = phoneOtpNumber(phone);
  if (!/^\d{6}$/.test(code.trim())) throw new Error('Enter the six-digit code from the voice call.');
  await currentUser(client, accountId);
  const { data, error } = await client.auth.verifyOtp({ phone: normalized, token: code.trim(), type: 'phone_change' });
  if (error) throw error;
  if (data.user?.id !== accountId || verifiedLoginPhone(data.user) !== normalized) {
    throw new Error('Phone verification did not link to this account. Reopen sign-in methods and try again.');
  }
}

export async function requestLoginEmail(client: SupabaseClient, accountId: string, value: string, redirectTo: string): Promise<void> {
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.');
  const user = await currentUser(client, accountId);
  if (verifiedLoginEmail(user)) throw new Error('An email is already linked. Use Account & privacy to change your sign-in email.');
  const { error } = await client.auth.updateUser({ email }, { emailRedirectTo: redirectTo });
  if (error) throw error;
}
