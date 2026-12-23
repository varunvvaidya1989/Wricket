import { type Href, useRouter } from 'expo-router';
import { useAuth } from '@/components/providers/AuthProvider';
import { sportEntry } from '@/lib/sports/platform/connectedExperience';
import { NON_CRICKET_SPORTS_ENABLED } from '@/lib/sports/platform/sportRelease';
import { StageButton } from './StageUI';

// Preserve this shared entry point for existing home and profile consumers.
export function MatchLauncher({ compact: _compact = false }: { compact?: boolean }) {
  const router = useRouter();
  const auth = useAuth();
  // With only cricket there is no sport to choose.
  const destination = NON_CRICKET_SPORTS_ENABLED ? '/start-match'
    : sportEntry('CRICKET', Boolean(auth.session), auth.profile?.connectedSports ?? [], true) ?? '/start-match';
  return <StageButton title="Start a match" onPress={() => router.push(destination as Href)} />;
}
