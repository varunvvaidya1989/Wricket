import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { callback } from 'react-native-nitro-modules';
import {
  RtmpPublisherView,
  requestRtmpPermissions,
  type CameraFacing,
  type RtmpPublisherViewMethods,
} from 'react-native-nitro-rtmp-publisher';

import type { QualityProfile } from '@/lib/streaming/contract';

import { joinIngestUrl, mapConnectionEvent, mapNetworkChange, mapThermal, overlayMethods } from './publisherLogic';
import type { PublisherEvent, PublisherHandle, PublisherPermissions, PublisherProps } from './types';

/**
 * Native publisher: camera preview + RTMPS upload through
 * react-native-nitro-rtmp-publisher (RootEncoder on Android, HaishinKit on iOS).
 * See docs/streaming/publisher-library.md. App code uses only this wrapper.
 *
 * Mount it only after requestPublisherPermissions() is granted: on Android the
 * capture pipeline is wired when the view mounts.
 *
 * The ingest URL contains the stream key. It lives in a ref for the life of
 * this component only, is never logged, and native messages (which can echo
 * it) are never forwarded.
 */

export const publisherSupported = true;

export async function requestPublisherPermissions(): Promise<PublisherPermissions> {
  return requestRtmpPermissions();
}

const AUDIO_SAMPLE_RATE = 44_100;
/** Library defaults to 5 attempts with escalating backoff; the app enforces the overall grace window. */
const NATIVE_RECONNECT_ATTEMPTS = 5;
const NATIVE_RECONNECT_BACKOFF_MS = 2_000;

function prepare(view: RtmpPublisherViewMethods, profile: QualityProfile): boolean {
  const rotation = view.getCameraOrientation();
  const video = view.prepareVideo(profile.width, profile.height, profile.fps, profile.videoBitrate, profile.keyframeIntervalSeconds, rotation);
  const audio = view.prepareAudio(profile.audioBitrate, AUDIO_SAMPLE_RATE, profile.audioBitrate >= 96_000);
  return video && audio;
}

export function Publisher({ ref, profile, onEvent, notificationText, onOverlaySupport, style }: PublisherProps) {
  const view = useRef<RtmpPublisherViewMethods | null>(null);
  const ingestUrl = useRef<string | null>(null);
  const facing = useRef<CameraFacing>('back');
  const onEventRef = useRef(onEvent);
  // The native view is configured once with the profile it first mounts with;
  // later changes go through applyProfile().
  const [initialProfile] = useState(profile);
  const prepared = useRef<QualityProfile>(initialProfile);

  useEffect(() => { onEventRef.current = onEvent; }, [onEvent]);
  const onOverlaySupportRef = useRef(onOverlaySupport);
  useEffect(() => { onOverlaySupportRef.current = onOverlaySupport; }, [onOverlaySupport]);

  const hybridRef = useMemo(() => callback((instance: RtmpPublisherViewMethods) => {
    view.current = instance;
    const emit = (event: PublisherEvent) => onEventRef.current(event);
    try {
      // Encoder before preview, as the library requires.
      if (!prepare(instance, initialProfile)) {
        emit({ type: 'error', code: 'START', message: 'This phone cannot encode video at the selected quality. Try a lower quality.' });
      }
      instance.startPreview(facing.current, initialProfile.width, initialProfile.height);
      instance.setAutoReconnect(NATIVE_RECONNECT_ATTEMPTS, NATIVE_RECONNECT_BACKOFF_MS);
      instance.setOnConnectionEvent((event, message) => {
        // Only the network kind is read from the message: it can echo the ingest URL.
        const network = mapNetworkChange(message);
        if (network) emit({ type: 'network', kind: network });
        const mapped = mapConnectionEvent(event);
        if (mapped) emit(mapped);
      });
      instance.setOnBitrateChange(bps => emit({ type: 'bitrate', bps }));
      instance.setOnThermalWarning(status => emit({ type: 'heat', level: mapThermal(status) }));
      // Burn-in: only the forked library has the overlay methods, and only
      // Android uses them until iOS is device-tested.
      onOverlaySupportRef.current?.(overlayMethods(Platform.OS, instance) !== undefined);
    } catch {
      emit({ type: 'error', code: 'START', message: 'The camera could not start. Close other camera apps and try again.' });
    }
  }), [initialProfile]);

  useEffect(() => () => {
    const instance = view.current;
    ingestUrl.current = null;
    view.current = null;
    try {
      if (instance?.isStreaming()) instance.stopStream();
      instance?.stopPreview();
    } catch {
      // The native view may already be torn down.
    }
  }, []);

  useImperativeHandle(ref, (): PublisherHandle => {
    const emit = (event: PublisherEvent) => onEventRef.current(event);
    const guard = (action: (instance: RtmpPublisherViewMethods) => void, failure: string) => {
      const instance = view.current;
      if (!instance) {
        emit({ type: 'error', code: 'START', message: 'The camera is not ready yet.' });
        return;
      }
      try {
        action(instance);
      } catch {
        emit({ type: 'error', code: 'UNKNOWN', message: failure });
      }
    };
    const reconfigure = (instance: RtmpPublisherViewMethods, next: QualityProfile) => {
      instance.stopPreview();
      prepare(instance, next);
      instance.startPreview(facing.current, next.width, next.height);
      prepared.current = next;
    };
    return {
      start(ingest, next) {
        let url: string;
        try {
          url = joinIngestUrl(ingest.rtmpsUrl, ingest.streamKey);
        } catch {
          emit({ type: 'error', code: 'START', message: 'The live video server sent unusable connection details.' });
          return;
        }
        guard(instance => {
          // Always prepare again: the encoder was set up when the screen opened,
          // before it turned to landscape, and would otherwise send portrait video.
          reconfigure(instance, next);
          ingestUrl.current = url;
          instance.startStream(url);
        }, 'The stream could not start on this phone.');
      },
      restart() {
        const url = ingestUrl.current;
        if (!url) return;
        guard(instance => { if (!instance.isStreaming()) instance.startStream(url); }, 'The stream could not reconnect.');
      },
      applyProfile(next) {
        guard(instance => {
          if (prepared.current.id === next.id) return;
          const live = instance.isStreaming();
          if (live) instance.stopStream();
          reconfigure(instance, next);
          if (live && ingestUrl.current) instance.startStream(ingestUrl.current);
        }, 'The stream quality could not be changed.');
      },
      stop() {
        ingestUrl.current = null;
        guard(instance => { instance.stopStream(); }, 'The stream could not be stopped cleanly.');
      },
      setMuted(muted) {
        guard(instance => instance.setAudioMuted(muted), 'The microphone could not be changed.');
      },
      switchCamera() {
        guard(instance => {
          instance.switchCamera();
          facing.current = facing.current === 'back' ? 'front' : 'back';
        }, 'The camera could not be switched.');
      },
      // Best effort and silent: a missing score graphic must never stop the stream.
      setOverlay(overlay) {
        const methods = view.current ? overlayMethods(Platform.OS, view.current) : undefined;
        try { methods?.setOverlay(overlay.path, overlay.x, overlay.y, overlay.width, overlay.height); } catch { /* ignored */ }
      },
      clearOverlay() {
        const methods = view.current ? overlayMethods(Platform.OS, view.current) : undefined;
        try { methods?.clearOverlay(); } catch { /* ignored */ }
      },
    };
  }, []);

  // collapsable={false}: Android must not re-parent the preview SurfaceView (library pitfall).
  return <View collapsable={false} style={[styles.root, style]}>
    <RtmpPublisherView
      style={StyleSheet.absoluteFill}
      hybridRef={hybridRef}
      forceHardwareCodec
      videoCodec="h264"
      audioCodec="aac"
      aspectRatioMode="adjust"
      mirrorPreview={false}
      mirrorStream={false}
      thermalWarningThreshold="moderate"
      audioSource="camcorder"
      noiseSuppression={false}
      // The screen is locked to landscape, so the picture is already level; the
      // library's auto-rotate (made for upright-locked apps) would turn it sideways.
      autoRotateStream={false}
      streamMode="quality"
      foregroundServiceTitle="SportStage is live"
      foregroundServiceText={notificationText ?? 'Streaming this match'}
      foregroundServiceIcon=""
      pictureInPictureEnabled={false}
    />
  </View>;
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000' },
});
