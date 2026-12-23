import { type Href, Redirect, useLocalSearchParams, useRouter } from 'expo-router';
import { useAuth } from '@/components/providers/AuthProvider';
import { StageButton, StageIntro, StagePage, StageSportGrid } from '@/components/sports/platform/StageUI';
import { sportEntry, stageSports } from '@/lib/sports/platform/connectedExperience';
import { NON_CRICKET_SPORTS_ENABLED } from '@/lib/sports/platform/sportRelease';

export default function SwitchSport() {
  const router = useRouter();
  const auth = useAuth();
  const { current } = useLocalSearchParams<{ current?: string }>();
  if (!NON_CRICKET_SPORTS_ENABLED) return <Redirect href="/live" />;
  return <StagePage focused title="Switch sport">
    <StageIntro eyebrow="YOUR SPORTS" title="Where to next?" description="Switching sports keeps your current match available to resume." />
    <StageSportGrid sports={stageSports} current={current} onChoose={code => {
      // Picking the sport you're already in just closes the picker.
      if (code === current) { if (router.canGoBack()) { router.back(); return; } }
      const destination = sportEntry(code, Boolean(auth.session), auth.profile?.connectedSports ?? []);
      // Replace the picker so Back returns to the previous sport, not to this list.
      if (destination) router.replace(destination as Href);
    }} />
    <StageButton title="All-sports home" onPress={() => router.navigate('/live')} />
    <StageButton title="Manage connected sports" onPress={() => auth.session ? router.push('/account') : router.push({ pathname: '/auth', params: { returnTo: '/account' } })} />
  </StagePage>;
}
