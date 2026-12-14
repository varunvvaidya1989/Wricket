import type { ConfigContext, ExpoConfig } from 'expo/config';

const STREAMING_USAGE = "Stream matches live from your phone's camera and microphone.";
type PluginEntry = NonNullable<ExpoConfig['plugins']>[number];
const pluginName = (entry: PluginEntry) => (Array.isArray(entry) ? entry[0] : entry);

/**
 * Live video builds only (EXPO_PUBLIC_ENABLE_LIVE_VIDEO=true): add the RTMP
 * publisher plugin and the camera/microphone access it needs. Every other
 * build keeps app.json's permissions exactly, so store builds without live
 * video declare nothing new. react-native.config.js keeps the native library
 * out of those builds too.
 */
export function withLiveVideo(config: ExpoConfig): ExpoConfig {
  const plugins: PluginEntry[] = [];
  for (const entry of config.plugins ?? []) {
    const name = pluginName(entry);
    const options = Array.isArray(entry) ? entry[1] ?? {} : {};
    if (name === 'expo-image-picker') {
      // Publisher first: Expo runs earlier plugins last, so its usage strings win.
      plugins.push(['react-native-nitro-rtmp-publisher', { ios: { cameraUsage: STREAMING_USAGE, microphoneUsage: STREAMING_USAGE } }]);
      plugins.push([name, { ...options, cameraPermission: STREAMING_USAGE, microphonePermission: STREAMING_USAGE }]);
    } else if (name === 'expo-audio') {
      plugins.push([name, { ...options, microphonePermission: STREAMING_USAGE, recordAudioAndroid: true }]);
    } else if (name === 'expo-video') {
      plugins.push([name, { ...options, supportsPictureInPicture: true, supportsBackgroundPlayback: true }]);
    } else {
      plugins.push(entry);
    }
  }
  if (!plugins.some(entry => pluginName(entry) === 'react-native-nitro-rtmp-publisher')) {
    plugins.push(['react-native-nitro-rtmp-publisher', { ios: { cameraUsage: STREAMING_USAGE, microphoneUsage: STREAMING_USAGE } }]);
  }
  const blocked = config.android?.blockedPermissions?.filter(permission => permission !== 'android.permission.RECORD_AUDIO');
  return { ...config, plugins, android: { ...config.android, blockedPermissions: blocked } };
}

/**
 * Pilot builds (APP_VARIANT=streaming-test) install beside the store app: own
 * package and name, and no verified https app links, which stay with the store app.
 */
export function asStreamingTestApp(config: ExpoConfig): ExpoConfig {
  return {
    ...config,
    name: 'SportStage Live Test',
    ios: { ...config.ios, bundleIdentifier: 'com.vcreativestudio.sportstage.streamingtest', associatedDomains: [] },
    android: { ...config.android, package: 'com.vcreativestudio.sportstage.streamingtest', intentFilters: [] },
  };
}

/** Preserve app.json, including local hosting changes. E2E and live video builds differ. */
export default function appConfig({ config }: ConfigContext): ExpoConfig {
  const configured = config as ExpoConfig;
  const withVideo = process.env.EXPO_PUBLIC_ENABLE_LIVE_VIDEO === 'true' ? withLiveVideo(configured) : configured;
  const base = process.env.APP_VARIANT === 'streaming-test' ? asStreamingTestApp(withVideo) : withVideo;
  if (process.env.EXPO_PUBLIC_WRICKET_E2E !== 'true') return base;
  const endpoint = new URL(process.env.EXPO_PUBLIC_SUPABASE_URL ?? '');
  if (!['http:', 'https:'].includes(endpoint.protocol)
    || !['127.0.0.1', 'localhost', '10.0.2.2'].includes(endpoint.hostname)
    || endpoint.port !== '54321' || endpoint.pathname !== '/'
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('E2E builds may only connect to the local Supabase test stack on port 54321.');
  }
  return {
    ...base,
    name: 'SportStage E2E',
    scheme: 'sportstage-e2e',
    ios: { ...base.ios, bundleIdentifier: 'com.vcreativestudio.sportstage.e2e', associatedDomains: [] },
    android: { ...base.android, package: 'com.vcreativestudio.sportstage.e2e', intentFilters: [] },
  };
}
