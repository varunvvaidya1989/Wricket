import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigContext, ExpoConfig } from 'expo/config';
import appConfig, { withLiveVideo } from './app.config';

afterEach(() => vi.unstubAllEnvs());
const base: ExpoConfig = {
  name: 'SportStage', slug: 'sportstage', web: { output: 'server' },
  ios: { bundleIdentifier: 'com.vcreativestudio.sportstage', associatedDomains: ['applinks:sportstageapp.com'] },
  android: { package: 'com.vcreativestudio.sportstage', intentFilters: [{ action: 'VIEW' }] },
};
const context = { config: base } as ConfigContext;

describe('isolated native build identity', () => {
  it('preserves the supplied application config outside E2E', () => {
    vi.stubEnv('EXPO_PUBLIC_WRICKET_E2E', undefined);
    expect(appConfig(context)).toBe(base);
  });
  it('uses a separate app ID and scheme without claiming production links', () => {
    vi.stubEnv('EXPO_PUBLIC_WRICKET_E2E', 'true');
    vi.stubEnv('EXPO_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54321');
    const result = appConfig(context);
    expect(result.ios?.bundleIdentifier).toBe('com.vcreativestudio.sportstage.e2e');
    expect(result.android?.package).toBe('com.vcreativestudio.sportstage.e2e');
    expect(result.ios?.associatedDomains).toEqual([]);
    expect(result.android?.intentFilters).toEqual([]);
    expect(result.scheme).toBe('sportstage-e2e');
    expect(result.web).toEqual({ output: 'server' });
    expect(base.ios?.bundleIdentifier).toBe('com.vcreativestudio.sportstage');
  });
  it('installs streaming test builds beside the store app', () => {
    vi.stubEnv('EXPO_PUBLIC_WRICKET_E2E', undefined);
    vi.stubEnv('EXPO_PUBLIC_ENABLE_LIVE_VIDEO', 'true');
    vi.stubEnv('APP_VARIANT', 'streaming-test');
    const result = appConfig(context);
    expect(result.name).toBe('SportStage Live Test');
    expect(result.android?.package).toBe('com.vcreativestudio.sportstage.streamingtest');
    expect(result.ios?.bundleIdentifier).toBe('com.vcreativestudio.sportstage.streamingtest');
    expect(result.android?.intentFilters).toEqual([]);
    expect(result.ios?.associatedDomains).toEqual([]);
    expect(result.slug).toBe('sportstage');
    expect(base.android?.package).toBe('com.vcreativestudio.sportstage');
  });
  it('refuses to compile an E2E app pointing at a hosted backend', () => {
    vi.stubEnv('EXPO_PUBLIC_WRICKET_E2E', 'true');
    vi.stubEnv('EXPO_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    expect(() => appConfig(context)).toThrow('local Supabase');
  });
});

describe('live video builds', () => {
  const withPlugins: ExpoConfig = {
    ...base,
    android: { ...base.android, blockedPermissions: ['android.permission.RECORD_AUDIO', 'android.permission.READ_CONTACTS'] },
    plugins: ['expo-video', ['expo-image-picker', { photosPermission: 'Photos', cameraPermission: false, microphonePermission: false }],
      ['expo-audio', { microphonePermission: false, recordAudioAndroid: false }]],
  };
  const names = (config: ExpoConfig) => (config.plugins ?? []).map(entry => (Array.isArray(entry) ? entry[0] : entry));

  it('adds no streaming plugin or permissions unless the flag is on', () => {
    vi.stubEnv('EXPO_PUBLIC_WRICKET_E2E', undefined);
    vi.stubEnv('EXPO_PUBLIC_ENABLE_LIVE_VIDEO', undefined);
    expect(appConfig({ config: withPlugins } as ConfigContext)).toBe(withPlugins);
  });

  it('adds the publisher before the image picker and unblocks camera and microphone', () => {
    const result = withLiveVideo(withPlugins);
    expect(names(result)).toEqual(['expo-video', 'react-native-nitro-rtmp-publisher', 'expo-image-picker', 'expo-audio']);
    const picker = result.plugins![2] as [string, Record<string, unknown>];
    expect(picker[1]).toMatchObject({ photosPermission: 'Photos' });
    expect(picker[1].cameraPermission).toEqual(expect.stringContaining('Stream matches'));
    expect((result.plugins![3] as [string, Record<string, unknown>])[1].recordAudioAndroid).toBe(true);
    expect(result.android?.blockedPermissions).toEqual(['android.permission.READ_CONTACTS']);
    expect(withPlugins.android?.blockedPermissions).toContain('android.permission.RECORD_AUDIO');
  });

  it('applies when the flag is set at build time', () => {
    vi.stubEnv('EXPO_PUBLIC_WRICKET_E2E', undefined);
    vi.stubEnv('EXPO_PUBLIC_ENABLE_LIVE_VIDEO', 'true');
    expect(names(appConfig({ config: withPlugins } as ConfigContext))).toContain('react-native-nitro-rtmp-publisher');
  });
});
