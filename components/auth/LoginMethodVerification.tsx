import React, { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import * as Linking from 'expo-linking';
import { useAuth } from '@/components/providers/AuthProvider';
import { StageButton, StageField, StageNotice, StageText } from '@/components/sports/platform/StageUI';
import { getSupabaseClient } from '@/lib/supabase/client';
import { authErrorMessage } from '@/lib/supabase/authErrors';
import { requestLoginEmail, requestLoginPhone, verifiedLoginEmail, verifiedLoginPhone, verifyLoginPhone } from '@/lib/auth/loginMethods';
import { normalizeE164Phone } from '@/lib/auth/phone';

function useResendCooldown() {
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!until) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  return { seconds: Math.max(0, Math.ceil((until - now) / 1000)), start: () => { const current = Date.now(); setNow(current); setUntil(current + 60000); } };
}

type VerificationProps = { value: string; disabled?: boolean; onBusyChange?: (busy: boolean) => void };

export function PhoneLoginVerification({ value, disabled, onBusyChange }: VerificationProps) {
  const auth = useAuth();
  const [sentPhone, setSentPhone] = useState<string>();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const cooldown = useResendCooldown();
  const linked = verifiedLoginPhone(auth.session?.user);
  useEffect(() => { setSentPhone(undefined); setCode(''); setError(undefined); }, [value]);
  const act = async (verify: boolean) => {
    if (pending.current || disabled || !auth.session || (!verify && cooldown.seconds > 0)) return;
    pending.current = true; setBusy(true); onBusyChange?.(true); setError(undefined);
    try {
      if (verify && sentPhone) {
        await verifyLoginPhone(getSupabaseClient(), auth.session.user.id, sentPhone, code);
        await auth.refreshSignInMethods();
        setCode(''); setSentPhone(undefined);
      } else {
        cooldown.start();
        const phone = await requestLoginPhone(getSupabaseClient(), auth.session.user.id, value);
        setSentPhone(phone); setCode('');
      }
    } catch (cause) { setError(authErrorMessage(cause, 'Could not verify your phone. Check the number and code, then try again.')); }
    finally { pending.current = false; setBusy(false); onBusyChange?.(false); }
  };
  if (linked) return <StageNotice>{linked === normalizeE164Phone(value) ? `Voice-call login verified: ${linked}.` : `Your sign-in phone is ${linked}. Changing contact details does not change this login.`}</StageNotice>;
  return <View style={{ gap: 12 }}>
    <StageText variant="small" muted>Verify this phone to use voice-call OTP on this same account. Answer the automated call and enter its six-digit code.</StageText>
    {sentPhone ? <>
      <StageText variant="small">Call requested for {sentPhone}.</StageText>
      <StageField label="Phone verification code" value={code} onChangeText={text => { setCode(text.replace(/\D/g, '').slice(0, 6)); setError(undefined); }} keyboardType="number-pad" maxLength={6} autoComplete="off" editable={!busy && !disabled} />
      <StageButton title="Verify phone for login" loading={busy} disabled={disabled || code.length !== 6} onPress={() => void act(true)} />
    </> : null}
    <StageButton title={cooldown.seconds ? `Request another call in ${cooldown.seconds}s` : sentPhone ? 'Call again to verify phone' : 'Verify phone by voice call'} loading={busy && !sentPhone} disabled={disabled || busy || cooldown.seconds > 0 || !normalizeE164Phone(value)} onPress={() => void act(false)} />
    {error ? <StageNotice danger>{error}</StageNotice> : null}
  </View>;
}

export function EmailLoginVerification({ value, disabled, onBusyChange }: VerificationProps) {
  const auth = useAuth();
  const [sentEmail, setSentEmail] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const cooldown = useResendCooldown();
  const linked = verifiedLoginEmail(auth.session?.user);
  const act = async (refresh: boolean) => {
    if (pending.current || disabled || !auth.session || (!refresh && cooldown.seconds > 0)) return;
    pending.current = true; setBusy(true); onBusyChange?.(true); setError(undefined);
    try {
      if (refresh) {
        const user = await auth.refreshSignInMethods();
        if (!verifiedLoginEmail(user)) setError('Email confirmation is still pending. Open the link in your inbox, then check again.');
      } else {
        cooldown.start();
        await requestLoginEmail(getSupabaseClient(), auth.session.user.id, value, Linking.createURL('account'));
        setSentEmail(value.trim());
      }
    } catch (cause) { setError(authErrorMessage(cause, 'Could not link your email. Use the confirmation link, then check again.')); }
    finally { pending.current = false; setBusy(false); onBusyChange?.(false); }
  };
  if (linked) return <StageNotice>Email login verified: {linked}. You can use an email sign-in link for this account.</StageNotice>;
  return <View style={{ gap: 12 }}>
    <StageText variant="small" muted>Confirm your email to use an email sign-in link on this same account.</StageText>
    <StageButton title={cooldown.seconds ? `Send another email in ${cooldown.seconds}s` : 'Send email confirmation'} loading={busy && !sentEmail} disabled={disabled || busy || cooldown.seconds > 0 || !value.trim()} onPress={() => void act(false)} />
    {sentEmail ? <>
      <StageNotice>Open the confirmation link sent to {sentEmail}. Return here afterward and check verification.</StageNotice>
      <StageButton title="Check email verification" loading={busy} disabled={disabled} onPress={() => void act(true)} />
    </> : null}
    {error ? <StageNotice danger>{error}</StageNotice> : null}
  </View>;
}
