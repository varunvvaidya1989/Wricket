import type { Session, User } from '@supabase/supabase-js';
import * as Linking from 'expo-linking';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

import { getSupabaseClient } from '@/lib/supabase/client';
import { deleteMyAccount } from '@/lib/supabase/accountDeletion';
import { CloudProfile, getCloudProfile, saveCloudProfile } from '@/lib/supabase/profiles';
import { safeAuthReturnFromUrl, safeAuthReturnTo } from '@/lib/auth/returnTo';
import { clearInitialRecoveryReturnTo, getInitialRecoveryReturnTo } from '@/lib/auth/recoveryIntent';
import { resetDb } from '@/lib/wricket/db/client';
import { requestPhoneOtp, verifyPhoneOtp } from '@/lib/auth/phoneOtp';

interface AuthContextValue {
  session: Session | null;
  profile: CloudProfile | null;
  loading: boolean;
  error: string | null;
  authLinkError: { code: string; message: string; returnTo?: string } | null;
  clearAuthLinkError(): void;
  recoveryReturnTo: string | undefined;
  clearRecoveryReturnTo(): void;
  signIn(email: string, password: string): Promise<void>;
  requestPhoneOtp(phone: string): Promise<void>;
  verifyPhoneOtp(phone: string, code: string): Promise<void>;
  signUp(email: string, password: string, draft?: { displayName: string; sportCodes: string[]; primarySportCode: string; phoneE164: string }, returnTo?: string): Promise<boolean>;
  signOutCurrentDevice(): Promise<void>;
  saveProfile(displayName: string): Promise<void>;
  refreshProfile(): Promise<void>;
  refreshSignInMethods(): Promise<User>;
  requestPasswordReset(email: string, returnTo?: string): Promise<void>;
  updatePassword(password: string, currentPassword?: string): Promise<void>;
  updateEmail(email: string): Promise<void>;
  updateMobile(phone: string | null): Promise<void>;
  resendSignupConfirmation(email: string, returnTo?: string): Promise<void>;
  sendMagicLink(email: string, returnTo?: string): Promise<void>;
  clearDeviceData(): Promise<void>;
  deleteAccount(confirmation: string): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<CloudProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [recoveryReturnTo, setRecoveryReturnTo] = useState(getInitialRecoveryReturnTo);
  const [error, setError] = useState<string | null>(null);
  const [authLinkError, setAuthLinkError] = useState<{ code: string; message: string; returnTo?: string } | null>(null);

  const loadProfile = useCallback(async (nextSession: Session | null) => {
    try {
      const nextProfile = nextSession ? await getCloudProfile(nextSession.user.id) : null;
      setProfile(nextProfile);
      setSession(nextSession);
      setError(null);
    } catch (cause) {
      // Retain the restored device session when profile transport is offline.
      // The route boundary grants only previously authorised native scoring.
      setProfile(null); setSession(nextSession);
      const detail = cause as { message?: unknown };
      throw new Error(typeof detail?.message === 'string' ? detail.message : 'Could not load cloud profile');
    }
  }, []);

  useEffect(() => {
    let client: ReturnType<typeof getSupabaseClient>;
    try {
      client = getSupabaseClient();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Supabase is not configured');
      setLoading(false);
      return;
    }
    client.auth.getSession()
      .then(({ data }) => loadProfile(data.session))
      .catch(cause => setError(cause instanceof Error ? cause.message : 'Could not restore cloud session'))
      .finally(() => setLoading(false));

    const createSessionFromUrl = async (url: string) => {
      const parsed = Linking.parse(url);
      const fragment = url.includes('#') ? new URLSearchParams(url.split('#')[1]) : null;
      const callbackReturnTo = safeAuthReturnFromUrl(url) ?? getInitialRecoveryReturnTo();
      if (callbackReturnTo && (parsed.path === 'reset-password' || fragment?.get('type') === 'recovery')) {
        setRecoveryReturnTo(callbackReturnTo);
      }
      const errorDescription = parsed.queryParams?.error_description ?? fragment?.get('error_description');
      const errorCode = parsed.queryParams?.error_code ?? fragment?.get('error_code');
      if (errorDescription) {
        setAuthLinkError({ code: String(errorCode ?? 'auth_link_invalid'), message: String(errorDescription), returnTo: callbackReturnTo });
        return;
      }
      const code = parsed.queryParams?.code;
      if (typeof code === 'string') {
        setAuthLinkError(null);
        const { error: exchangeError } = await client.auth.exchangeCodeForSession(code);
        if (exchangeError) throw exchangeError;
        return;
      }
      const accessToken = parsed.queryParams?.access_token ?? fragment?.get('access_token');
      const refreshToken = parsed.queryParams?.refresh_token ?? fragment?.get('refresh_token');
      if (typeof accessToken === 'string' && typeof refreshToken === 'string') {
        setAuthLinkError(null);
        const { error: sessionError } = await client.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
        if (sessionError) throw sessionError;
      }
    };
    const handleUrl = (url: string | null) => {
      if (!url) return;
      void createSessionFromUrl(url).catch(cause => {
        const authCause = cause as { code?: unknown; message?: unknown };
        setAuthLinkError({
          code: typeof authCause.code === 'string' ? authCause.code : 'auth_link_invalid',
          message: typeof authCause.message === 'string' ? authCause.message : 'Could not open authentication link',
          returnTo: safeAuthReturnFromUrl(url) ?? getInitialRecoveryReturnTo(),
        });
      });
    };
    void Linking.getInitialURL().then(handleUrl);
    const linkingSubscription = Linking.addEventListener('url', ({ url }) => handleUrl(url));

    const { data } = client.auth.onAuthStateChange((_event, nextSession) => {
      setTimeout(() => {
        loadProfile(nextSession).catch(cause => {
          setProfile(null);
          setError(cause instanceof Error ? cause.message : 'Could not load cloud profile');
        });
      }, 0);
    });
    return () => {
      data.subscription.unsubscribe();
      linkingSubscription.remove();
    };
  }, [loadProfile]);

  const value = useMemo<AuthContextValue>(() => ({
    session,
    profile,
    loading,
    error,
    authLinkError,
    clearAuthLinkError() { setAuthLinkError(null); },
    recoveryReturnTo,
    clearRecoveryReturnTo() { clearInitialRecoveryReturnTo(); setRecoveryReturnTo(undefined); },
    async signIn(email, password) {
      const { error } = await getSupabaseClient().auth.signInWithPassword({ email: email.trim(), password });
      if (error) throw error;
    },
    async requestPhoneOtp(phone) { await requestPhoneOtp(getSupabaseClient(), phone); },
    async verifyPhoneOtp(phone, code) { await verifyPhoneOtp(getSupabaseClient(), phone, code); },
    async signUp(email, password, draft, returnTo) {
      const { data, error } = await getSupabaseClient().auth.signUp({
        email: email.trim(),
        password,
        options: {
          emailRedirectTo: Linking.createURL('onboarding', {
            queryParams: safeAuthReturnTo(returnTo) ? { returnTo: safeAuthReturnTo(returnTo)! } : undefined,
          }),
          ...(draft ? { data: {
            display_name: draft.displayName.trim(),
            primary_sport_code: draft.primarySportCode,
            sport_codes: draft.sportCodes,
            mobile_e164: draft.phoneE164,
          } } : {}),
        },
      });
      if (error) throw error;
      return Boolean(data.session);
    },
    async signOutCurrentDevice() {
      const { error } = await getSupabaseClient().auth.signOut({ scope: 'local' });
      if (error) throw error;
      clearInitialRecoveryReturnTo(); setRecoveryReturnTo(undefined);
    },
    async saveProfile(displayName) {
      if (!session) throw new Error('Sign in before creating a profile');
      setProfile(await saveCloudProfile(session.user, displayName));
    },
    async refreshProfile() {
      if (!session) { setProfile(null); return; }
      setProfile(await getCloudProfile(session.user.id));
    },
    async refreshSignInMethods() {
      const { data, error } = await getSupabaseClient().auth.getUser();
      if (error) throw error;
      if (!data.user || data.user.id !== session?.user.id) throw new Error('Sign in again to manage your login methods.');
      setSession(current => current?.user.id === data.user.id ? { ...current, user: data.user } : current);
      return data.user;
    },
    async requestPasswordReset(email, returnTo) {
      const { error } = await getSupabaseClient().auth.resetPasswordForEmail(email.trim(), {
        redirectTo: Linking.createURL('reset-password', { queryParams: safeAuthReturnTo(returnTo) ? { returnTo: safeAuthReturnTo(returnTo)! } : undefined }),
      });
      if (error) throw error;
    },
    async updatePassword(password, currentPassword) {
      const { error } = await getSupabaseClient().auth.updateUser({
        password,
        ...(currentPassword ? { current_password: currentPassword } : {}),
      });
      if (error) throw error;
    },
    async updateEmail(email) {
      const { error } = await getSupabaseClient().auth.updateUser(
        { email: email.trim() },
        { emailRedirectTo: Linking.createURL('account') },
      );
      if (error) throw error;
    },
    async updateMobile(phone) {
      const { error } = await getSupabaseClient().auth.updateUser({
        data: { mobile_e164: phone, pending_phone_e164: null },
      });
      if (error) throw error;
    },
    async resendSignupConfirmation(email, returnTo) {
      const { error } = await getSupabaseClient().auth.resend({
        type: 'signup',
        email: email.trim(),
        options: { emailRedirectTo: Linking.createURL('onboarding', { queryParams: safeAuthReturnTo(returnTo) ? { returnTo: safeAuthReturnTo(returnTo)! } : undefined }) },
      });
      if (error) throw error;
    },
    async sendMagicLink(email, returnTo) {
      const { error } = await getSupabaseClient().auth.signInWithOtp({
        email: email.trim(),
        options: {
          emailRedirectTo: Linking.createURL('', {
            queryParams: safeAuthReturnTo(returnTo) ? { returnTo: safeAuthReturnTo(returnTo)! } : undefined,
          }),
          shouldCreateUser: false,
        },
      });
      if (error) throw error;
    },
    async clearDeviceData() {
      await resetDb();
    },
    async deleteAccount(confirmation) {
      const client = getSupabaseClient();
      await deleteMyAccount(client, confirmation);
      await resetDb();
      await client.auth.signOut({ scope: 'local' });
      clearInitialRecoveryReturnTo(); setRecoveryReturnTo(undefined);
      setSession(null);
      setProfile(null);
    },
  }), [authLinkError, error, loading, profile, recoveryReturnTo, session]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used within AuthProvider');
  return value;
}
