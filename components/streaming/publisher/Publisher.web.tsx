import React, { useImperativeHandle } from 'react';
import { StyleSheet, View } from 'react-native';

import { colors } from '@/lib/wricket/presentation/design';

import { PublisherUnavailable } from './PublisherUnavailable';
import type { PublisherHandle, PublisherPermissions, PublisherProps } from './types';

/**
 * Web fallback. Browsers cannot publish RTMPS, so streaming needs the
 * SportStage mobile app. Same exports as Publisher.tsx; starting reports an
 * error and every other action does nothing.
 */

export const publisherSupported = false;

export async function requestPublisherPermissions(): Promise<PublisherPermissions> {
  return { granted: false, camera: 'unknown', microphone: 'unknown', notifications: 'unknown' };
}

const UNSUPPORTED = 'Live streaming needs the SportStage app on a phone.';

export function Publisher({ ref, onEvent, style }: PublisherProps) {
  useImperativeHandle(ref, (): PublisherHandle => {
    const unsupported = () => onEvent({ type: 'error', code: 'START', message: UNSUPPORTED });
    return {
      start: unsupported,
      restart: unsupported,
      applyProfile: () => undefined,
      stop: () => undefined,
      setMuted: () => undefined,
      switchCamera: () => undefined,
      setOverlay: () => undefined,
      clearOverlay: () => undefined,
    };
  }, [onEvent]);
  return <View style={[styles.root, style]}>
    <PublisherUnavailable />
  </View>;
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg, justifyContent: 'center', padding: 24 },
});
