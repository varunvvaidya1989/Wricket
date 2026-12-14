import React, { useEffect, useState } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import { EmailLoginVerification, PhoneLoginVerification } from '@/components/auth/LoginMethodVerification';
import { StageField, StageIntro, StageNotice, StagePage, StageText } from '@/components/sports/platform/StageUI';
import { verifiedLoginEmail, verifiedLoginPhone } from '@/lib/auth/loginMethods';
import { accountDetailsApi } from '@/lib/supabase/accountDetailsApi';

export default function LoginMethodsScreen() {
  const auth = useAuth();
  const [email, setEmail] = useState(auth.session?.user.email ?? '');
  const [phone, setPhone] = useState(verifiedLoginPhone(auth.session?.user) ?? '');
  const [busy, setBusy] = useState(false);
  const accountId = auth.session?.user.id;
  const linkedEmail = verifiedLoginEmail(auth.session?.user);
  const linkedPhone = verifiedLoginPhone(auth.session?.user);
  useEffect(() => {
    if (linkedEmail) setEmail(linkedEmail);
    if (linkedPhone) setPhone(linkedPhone);
  }, [linkedEmail, linkedPhone]);
  useEffect(() => {
    let active = true;
    if (accountId) void accountDetailsApi.getMine(accountId).then(details => {
      if (!active) return;
      setEmail(current => current || details?.contact_email || '');
      setPhone(current => current || details?.contact_phone || '');
    }).catch(() => undefined);
    return () => { active = false; };
  }, [accountId]);
  return <StagePage focused title="Sign-in methods">
    <StageIntro eyebrow="ONE SPORTSTAGE ACCOUNT" title="Two ways to sign in." description="Link your verified email and phone to keep the same profile, teams and records whichever method you use." />
    <StageText variant="eyebrow" muted>EMAIL</StageText>
    <StageField label="Sign-in email" value={email} onChangeText={setEmail} editable={!busy && !verifiedLoginEmail(auth.session?.user)} keyboardType="email-address" autoComplete="email" autoCapitalize="none" autoCorrect={false} />
    <EmailLoginVerification value={email} disabled={busy} onBusyChange={setBusy} />
    <StageText variant="eyebrow" muted>VOICE CALL</StageText>
    <StageField label="Sign-in phone" value={phone} onChangeText={setPhone} editable={!busy && !verifiedLoginPhone(auth.session?.user)} keyboardType="phone-pad" autoComplete="tel" placeholder="+91 98765 43210" />
    <PhoneLoginVerification value={phone} disabled={busy} onBusyChange={setBusy} />
    <StageNotice>If an email or phone already belongs to another account, sign in to that account or contact support. Accounts are not merged automatically.</StageNotice>
  </StagePage>;
}
