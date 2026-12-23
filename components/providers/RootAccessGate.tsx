import { type Href, useGlobalSearchParams, useRouter, useSegments } from 'expo-router';
import React, { useEffect } from 'react';
import { Platform } from 'react-native';

import { safeAuthReturnTo } from '@/lib/auth/returnTo';
import { isLiveVideoEnabled } from '@/lib/streaming/contract';
import { canResumeOfflineScoring, isOfflineError } from '@/lib/auth/offlineScoring';
import { isSportReleased, routeSportCode } from '@/lib/sports/platform/sportRelease';
import { sportHome } from '@/lib/sports/platform/connectedExperience';
import { useAuth } from './AuthProvider';

export function RootAccessGate({ children }: { children: React.ReactNode }) {
  const auth = useAuth();
  const segments = useSegments();
  const router = useRouter();
  const { returnTo, token, section, id: routeMatchId } = useGlobalSearchParams<{ returnTo?: string; token?: string; section?: string; id?: string }>();
  const root: string | undefined = segments[0];
  const isTeamInvitation = root === 'wricket' && segments[1] === 'team' && segments[2] === 'join';
  const isTournamentInvitation = root === 'wricket' && segments[1] === 'tournament' && String(segments[2]) === 'join';
  const requiredSport = routeSportCode(root);
  const sportHidden = Boolean(requiredSport) && !isSportReleased(requiredSport!);
  const isSportCompetition = root !== 'wricket' && Boolean(requiredSport) && !sportHidden && segments[1] === 'competition';
  // Guest live-video page: handles its own access (the stream's read rule decides).
  const isSportMatchWatch = isLiveVideoEnabled() && root !== 'wricket' && Boolean(requiredSport) && !sportHidden && segments[1] === 'match' && String(segments[3]) === 'watch';
  const competitionReturn = isSportCompetition ? safeAuthReturnTo(`/${root}/competition/${routeMatchId}${section ? `?section=${section}` : ''}`) : undefined;
  const authReturnTo = safeAuthReturnTo(returnTo) ?? competitionReturn ?? (isTeamInvitation ? safeAuthReturnTo(`/wricket/team/join?token=${token ?? ''}`) : isTournamentInvitation ? safeAuthReturnTo(`/wricket/tournament/join?token=${token ?? ''}`) : undefined);

  useEffect(() => {
    // Public views handle their own access and remain reachable during account setup.
    if (root === 'support' || root === 'tournament') return;
    if (auth.loading) return;
    if (auth.authLinkError) {
      if (root !== 'auth-link-error') router.replace({ pathname: '/auth-link-error', params: (auth.authLinkError?.returnTo ?? authReturnTo) ? { returnTo: (auth.authLinkError?.returnTo ?? authReturnTo)! } : {} });
      return;
    }
    const publicAuthRoute = isSportCompetition || isSportMatchWatch || isTeamInvitation || isTournamentInvitation || root === 'live' || root === 'explore' || root === 'start-match' || root === 'switch-sport' || root === 'player' || root === 'match' || root === 'auth' || root === 'auth-link-error' || root === 'forgot-password' || root === 'reset-password';
    if (!auth.session) {
      if (!publicAuthRoute) router.replace(root === 'account' ? '/auth' : '/live');
      return;
    }
    const onboardingComplete = auth.profile?.onboardingStatus === 'COMPLETED' && Boolean(auth.profile.primarySport) && auth.profile.detailsComplete !== false;
    if (!onboardingComplete) {
      if (Platform.OS !== 'web' && isOfflineError(auth.error) && root === 'wricket') {
        let cancelled = false;
        const scoringSegments = segments.map((segment,index) => index === 2 && segment === '[id]' ? routeMatchId ?? segment : segment);
        void canResumeOfflineScoring({ platform: Platform.OS,segments: scoringSegments,accountId: auth.session.user.id,profileError: auth.error })
          .then(allowed => { if (!cancelled && !allowed) router.replace('/live'); })
          .catch(() => { if (!cancelled) router.replace('/live'); });
        return () => { cancelled = true; };
      }
      if (root !== 'onboarding' && root !== 'login-methods') router.replace({ pathname: '/onboarding', params: authReturnTo ? { returnTo: authReturnTo } : {} });
      return;
    }
    if (root === 'onboarding') {
      router.replace((sportHome(auth.profile!.primarySport!.code) ?? '/live') as Href);
      return;
    }
    if (authReturnTo && !root) {
      router.replace(authReturnTo as Href);
      return;
    }
    if (root === 'auth' || root === 'auth-link-error' || root === 'forgot-password') {
      router.replace((authReturnTo ?? '/') as Href);
      return;
    }
    if (sportHidden) {
      router.replace('/live');
      return;
    }
    const hasSportAccess = !requiredSport || isSportMatchWatch || (
      auth.profile?.connectedSports.some(
        sport => sport.code === requiredSport && sport.accessStatus === 'ACTIVE',
      )
    );
    if (!hasSportAccess) {
      const setupReturn = root && segments[1] === 'match' && segments[2] === 'new' ? safeAuthReturnTo(`/${root}/match/new`) : undefined;
      // A released sport the player has not added yet: offer to add it, then return to that sport.
      const sportReturn = requiredSport ? safeAuthReturnTo(sportHome(requiredSport) ?? '') : undefined;
      const accessReturn = setupReturn ?? competitionReturn ?? sportReturn;
      if (accessReturn) router.replace({ pathname: '/account', params: { returnTo: accessReturn } });
      else router.replace('/apps');
    }
  }, [auth.authLinkError, auth.error, auth.loading, auth.profile, auth.session, authReturnTo, competitionReturn, isSportCompetition, isSportMatchWatch, isTeamInvitation, isTournamentInvitation, requiredSport, root, router, segments, sportHidden, routeMatchId]);

  // Keep the root navigator mounted so initial native links can resolve while
  // restoring auth. The launch boundary covers and disables the routes.
  return <>{children}</>;
}
