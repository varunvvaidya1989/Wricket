import { SportGoLiveRoute } from '@/components/streaming/publisher/SportGoLiveRoute';

/** Streaming phone: "Go live" for a badminton match. Off unless live video is enabled. */
export default function BadmintonMatchStreamScreen() {
  return <SportGoLiveRoute sport="BADMINTON" />;
}
