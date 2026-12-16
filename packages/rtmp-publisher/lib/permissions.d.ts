/**
 * Result of {@link requestRtmpPermissions}. `granted` is `true` only when both
 * camera AND microphone access are available. `notifications` is reported
 * separately — it isn't required for the capture pipeline itself, but on
 * Android 13+ the foreground-service notification (set via
 * `foregroundServiceTitle`) silently won't appear if denied, and some OEMs
 * (Pixel, OnePlus, Xiaomi) then kill the service mid-stream.
 */
export type RtmpPermissionResult = {
    granted: boolean;
    /** Per-permission breakdown. `'granted'` / `'denied'` / `'unknown'`. */
    camera: 'granted' | 'denied' | 'unknown';
    microphone: 'granted' | 'denied' | 'unknown';
    /** Android 13+ only. `'unknown'` on iOS and on Android ≤ 12 (no runtime grant). */
    notifications: 'granted' | 'denied' | 'unknown';
};
/**
 * Request the camera + microphone permissions the publisher needs, plus
 * `POST_NOTIFICATIONS` on Android 13+ so the FG-service notification can
 * actually appear when streaming is started with a non-empty
 * `foregroundServiceTitle`. Platform-agnostic so JS callers can use a single
 * code path.
 *
 * - **Android**: shows the standard runtime permission dialogs via
 *   `PermissionsAndroid.requestMultiple`. Returns the user's choices.
 *   `POST_NOTIFICATIONS` is only requested on API 33+; on older Android it's
 *   implicitly granted and reported as `'unknown'`.
 * - **iOS**: returns `granted: true` immediately without prompting — iOS shows
 *   the system permission dialog automatically the first time the publisher
 *   actually accesses `AVCaptureDevice`. The capture pipeline stays idle until
 *   the user accepts, so it's safe to mount the publisher view first.
 *
 * Call this once on app launch (before mounting `<RtmpPublisherView>` on
 * Android) so audio capture is fully wired by the time `prepareAudio` runs
 * and so the FG notification is visible the moment `startStream` posts it.
 *
 * @example
 * ```tsx
 * useEffect(() => {
 *   requestRtmpPermissions().then(({ granted, notifications }) => {
 *     if (!granted) Alert.alert('Camera + microphone permissions required')
 *     if (notifications === 'denied') {
 *       // Optional: warn the user that the live-stream notification
 *       // won't appear and OEM may suspend the background stream.
 *     }
 *     setPermissionsReady(granted)
 *   })
 * }, [])
 * ```
 */
export declare function requestRtmpPermissions(): Promise<RtmpPermissionResult>;
