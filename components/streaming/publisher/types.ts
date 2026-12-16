import type { Ref } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';

import type { QualityProfile } from '@/lib/streaming/contract';
import type { HeatLevel, NetworkKind } from '@/lib/streaming/qualitySelection';

/**
 * The only publisher API app code may use. Implemented by Publisher.tsx
 * (native, react-native-nitro-rtmp-publisher) and Publisher.web.tsx (fallback).
 */

/** In-memory ingest details from streamApi.credentials. Never log or persist. */
export interface PublisherIngest { rtmpsUrl: string; streamKey: string }

export type PublisherEvent =
  | { type: 'connected' }
  /** willRetry: the library is already retrying by itself. */
  | { type: 'disconnected'; willRetry: boolean }
  | { type: 'bitrate'; bps: number }
  | { type: 'heat'; level: HeatLevel }
  /** The phone's default network switched while streaming (WIFI or CELLULAR). */
  | { type: 'network'; kind: Exclude<NetworkKind, 'UNKNOWN'> }
  /** message is safe to show: it never contains the ingest URL or key. */
  | { type: 'error'; code: 'AUTH' | 'START' | 'UNKNOWN'; message: string };

/**
 * An image drawn into the video (the burned-in score). `path` is a local PNG
 * (react-native-view-shot tmpfile); x/y/width/height are % of the frame.
 */
export interface PublisherOverlay { path: string; x: number; y: number; width: number; height: number }

export interface PublisherHandle {
  start(ingest: PublisherIngest, profile: QualityProfile): void;
  /** Restart with the ingest from the last start() (after the library gave up retrying). */
  restart(): void;
  /** Switch encoder profile. Reconnects quickly if live. */
  applyProfile(profile: QualityProfile): void;
  /** Stops streaming and forgets the ingest details. Preview keeps running. */
  stop(): void;
  setMuted(muted: boolean): void;
  switchCamera(): void;
  /** Draw (or replace) the overlay. No-op where unsupported (see onOverlaySupport). */
  setOverlay(overlay: PublisherOverlay): void;
  clearOverlay(): void;
}

export interface PublisherProps {
  ref?: Ref<PublisherHandle>;
  profile: QualityProfile;
  onEvent: (event: PublisherEvent) => void;
  /** Android foreground-service notification text while live. */
  notificationText?: string;
  /**
   * Called once the camera view is ready: whether this phone can draw an image
   * into the video (Android with the forked publisher; iOS not yet).
   */
  onOverlaySupport?: (supported: boolean) => void;
  style?: StyleProp<ViewStyle>;
}

export interface PublisherPermissions {
  granted: boolean;
  camera: 'granted' | 'denied' | 'unknown';
  microphone: 'granted' | 'denied' | 'unknown';
  /** Android 13+: needed for the "streaming" notification that keeps the stream alive. */
  notifications: 'granted' | 'denied' | 'unknown';
}
