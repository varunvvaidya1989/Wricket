import React from 'react';

import { Screen } from '@/components/ui/Screen';
import { TournamentsScreen } from './index';

// Top-level Tournaments section: organising and following competitions is a
// primary cricket task, so it sits in the section row rather than inside My game.
export default function TournamentsTab() {
  return <Screen padded={false} edges={['left', 'right', 'bottom']}>
    <TournamentsScreen embedded />
  </Screen>;
}
