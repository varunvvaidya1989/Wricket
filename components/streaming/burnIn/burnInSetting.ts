/**
 * "Show score in the video" on Go live (phase 2). Android only until iOS is
 * device-tested; needs the forked publisher (the view reports support once the
 * camera is ready). Default on when supported.
 */
export const BURN_IN_DEFAULT_ON = true;

export const BURN_IN_TITLE = 'Show score in the video';
export const BURN_IN_DETAIL = 'Draws the score into the video itself, so it is in the YouTube video and the recording. Shows team or side names only, never player names.';

/** Whether the toggle is shown (support not yet known counts as possible on Android). */
export function burnInOffered(os: string, nativeSupport: boolean | undefined): boolean {
  return os === 'android' && nativeSupport !== false;
}

/** Whether the score is drawn into the video (and `burnedInScore: true` is sent). */
export function burnInActive(os: string, nativeSupport: boolean | undefined, choice: boolean): boolean {
  return os === 'android' && nativeSupport === true && choice;
}
