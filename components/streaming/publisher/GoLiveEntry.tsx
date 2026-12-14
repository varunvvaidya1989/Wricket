import type React from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { isCloudMatchId } from './publisherLogic';

/**
 * "Go live" in the scorer's Match controls. Render only when
 * isLiveVideoEnabled(): it lives on the scoring screen, which already requires
 * scoring access, and the stream functions re-check that on the server.
 * Local-only (never synced) matches cannot be streamed, so nothing shows.
 */
export function GoLiveEntry({ onOpen, render }: {
  /** Called before navigating, e.g. to close the controls sheet. */
  onOpen: () => void;
  render: (open: () => void) => React.ReactNode;
}) {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const router = useRouter();
  if (!isCloudMatchId(id)) return null;
  const open = () => {
    onOpen();
    router.push({ pathname: '/wricket/match/[id]/stream', params: { id } });
  };
  return render(open);
}
