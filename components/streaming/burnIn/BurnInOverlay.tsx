import React, { useEffect, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { captureRef } from 'react-native-view-shot';

import type { BurnInLabels } from './burnInLabels';
import { BurnInScoreBar } from './BurnInScoreBar';
import { createBurnInScheduler, type BurnInScheduler, type OverlayTarget } from './burnInScheduler';

/**
 * Hidden, off-screen rendering of the burned-in score bar. On every change of
 * what is drawn (labels.key) it captures the bar to a temporary PNG
 * (debounced, latest wins) and hands the path to the publisher, which draws it
 * into the video. Renders nothing and clears the overlay when not `active`.
 */
export function BurnInOverlay({ labels, active, target }: {
  labels: BurnInLabels | undefined;
  active: boolean;
  /** The publisher (read lazily so a remounted publisher is picked up). */
  target: () => OverlayTarget | null;
}) {
  const view = useRef<View>(null);
  const targetRef = useRef(target);
  useEffect(() => { targetRef.current = target; }, [target]);
  const scheduler = useRef<BurnInScheduler | null>(null);

  useEffect(() => {
    if (!active) return undefined;
    const instance = createBurnInScheduler({
      capture: async (_labels, geometry) => {
        if (!view.current) throw new Error('burn-in view not mounted');
        // Pixel-exact PNG in the app cache; the native side deletes it after decoding.
        return captureRef(view, { format: 'png', quality: 1, result: 'tmpfile', width: geometry.pixelWidth, height: geometry.pixelHeight });
      },
      target: () => targetRef.current(),
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
    scheduler.current = instance;
    return () => {
      instance.dispose();
      scheduler.current = null;
    };
  }, [active]);

  const key = active ? labels?.key : undefined;
  useEffect(() => {
    scheduler.current?.update(active ? labels : undefined);
    // Only a change of what is drawn matters (labels.key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, key]);

  if (!active || !labels) return null;
  // Off-screen (not opacity 0, which can capture transparent); collapsable=false
  // keeps a real native view for the capture.
  return <View style={styles.offscreen} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
    <View ref={view} collapsable={false} style={styles.capture}>
      <BurnInScoreBar labels={labels} />
    </View>
  </View>;
}

const styles = StyleSheet.create({
  offscreen: { position: 'absolute', left: -10000, top: 0 },
  capture: { backgroundColor: 'transparent', alignSelf: 'flex-start' },
});
