// The RTMP publisher's Android library declares camera, microphone,
// notification and foreground-service permissions plus a camera service.
// Link it only into live video builds (EXPO_PUBLIC_ENABLE_LIVE_VIDEO=true) so
// every other Android build declares nothing new. See app.config.ts.
//
// Expo SDK 54 autolinking deep-merges this override and loses `android: null`,
// so point Android at a folder that does not exist: with no manifest or gradle
// file the resolver skips the package. Verified with
// `npx expo-modules-autolinking react-native-config --platform android --json`.
// iOS has no equivalent hook; there it only adds code, and usage strings come
// from the plugin (live video builds only). Revisit before the iOS launch.
const liveVideo = process.env.EXPO_PUBLIC_ENABLE_LIVE_VIDEO === 'true';

module.exports = {
  dependencies: liveVideo ? {} : {
    'react-native-nitro-rtmp-publisher': { platforms: { android: { sourceDir: '__live_video_disabled__' } } },
  },
};
