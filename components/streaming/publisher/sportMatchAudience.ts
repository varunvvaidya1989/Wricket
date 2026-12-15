import { getSupabaseClient } from '@/lib/supabase/client';
import { sportScoringApi } from '@/lib/supabase/sportScoringApi';

import type { SportMatchAudience } from './publisherLogic';

/**
 * Who a racquet-sport match can be streamed to: a friendly (no competition)
 * or a competition match, and whether that competition is PUBLIC. Reads the
 * match through the sport scoring API the score screen already uses, then the
 * competition's visibility column only. If the competition cannot be read,
 * it is treated as not public, so the default audience stays the narrower
 * one; stream-create checks the real rules on the server either way.
 */
export async function loadSportMatchAudience(matchId: string): Promise<SportMatchAudience> {
  const match = await sportScoringApi.feed(matchId);
  if (!match.competitionId) return { friendly: true, competitionPublic: false };
  try {
    const { data, error } = await getSupabaseClient().from('sport_competitions')
      .select('visibility')
      .eq('id', match.competitionId)
      .maybeSingle();
    if (error) throw error;
    return { friendly: false, competitionPublic: (data as { visibility?: unknown } | null)?.visibility === 'PUBLIC' };
  } catch {
    return { friendly: false, competitionPublic: false };
  }
}
