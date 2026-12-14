import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import {
  fetchFighterById,
  fetchFighterFightHistory,
  fetchFighterRankings,
  fetchFighterRatingsByFighterId,
  fetchQualityWinsByFighterId,
} from '@/data/lib/data';
import { fetchFighterRatingHistory, fetchFighterUfcFightStats } from '@/data/lib/fighter-profile-data';
import { legacyRedirectSlug } from '@/data/lib/fighter-redirect';
import { fetchFighterBySlug } from '@/data/lib/fighter-slug-data';
import { isNumericSlug, slugify } from '@/data/lib/slug';

// Shared by the fighter page, its generateMetadata and its opengraph-image:
// React's cache() dedupes the calls made while rendering one request, so the
// fighter is fetched once even though several entry points need it.

//
// The heavy per-fighter reads are also kept in Next's Data Cache for an hour
// (unstable_cache, keyed by fighter id): every page view, robots included, used
// to re-download the whole fight history from Neon and burn the monthly
// transfer quota. Fighter data only changes when the scrapers run, so an hour
// of staleness is fine. Kept here rather than in data.ts because
// unstable_cache only works inside the Next runtime, and the tsx scripts import
// data.ts directly.
const FIGHTER_CACHE_SECONDS = 60 * 60;

function cachedByFighter<T>(name: string, load: (fighterId: string) => Promise<T>) {
  return cache(unstable_cache(load, [`fighter-page-${name}-v1`], { revalidate: FIGHTER_CACHE_SECONDS }));
}

export const getFighterRatings = cachedByFighter('ratings', (id) => fetchFighterRatingsByFighterId(id));
export const getFighterFightHistory = cachedByFighter('fight-history', (id) => fetchFighterFightHistory(id));
export const getFighterRankings = cachedByFighter('rankings', (id) => fetchFighterRankings(id));
export const getFighterQualityWins = cachedByFighter('quality-wins', (id) => fetchQualityWinsByFighterId(id));
export const getFighterRatingHistory = cachedByFighter('rating-history', (id) => fetchFighterRatingHistory(id));
export const getFighterUfcFightStats = cachedByFighter('ufc-fight-stats', (id) => fetchFighterUfcFightStats(id));

export type FighterRoute =
  | { kind: 'notFound' }
  // Legacy/odd URL: send the visitor to this canonical path.
  | { kind: 'redirect'; to: string }
  | { kind: 'found'; fighter: NonNullable<Awaited<ReturnType<typeof fetchFighterById>>>; canonicalPath: string };

const MAX_ID_DIGITS = 9;

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Resolves the `[slug]` URL segment of /fighters/[slug].
 *  - "/fighters/islam-makhachev": looked up by slug (best row, see fetchFighterBySlug).
 *    A non-canonical spelling ("Islam-Makhachev") redirects to the lowercase slug.
 *  - "/fighters/11" (legacy): looked up by id, then redirected to the slug URL, but
 *    only when that slug leads back to the same person (same row, or a sibling row of
 *    the same fighter). Otherwise (homonyms, non-Latin names) the numeric URL is
 *    served as is, and is its own canonical. A slug URL never redirects to a numeric
 *    one, so there is no loop.
 */
export const resolveFighterRoute = cache(async (segment: string): Promise<FighterRoute> => {
  const raw = decodeSegment(segment);

  if (isNumericSlug(raw)) {
    if (raw.length > MAX_ID_DIGITS) return { kind: 'notFound' }; // would overflow the INT id column
    const fighter = await fetchFighterById(raw);
    if (!fighter) return { kind: 'notFound' };
    const slug = await legacyRedirectSlug(fighter);
    if (slug) return { kind: 'redirect', to: `/fighters/${slug}` };
    return { kind: 'found', fighter, canonicalPath: `/fighters/${fighter.id}` };
  }

  const slug = slugify(raw);
  if (!slug || isNumericSlug(slug)) return { kind: 'notFound' };
  if (slug !== raw) return { kind: 'redirect', to: `/fighters/${slug}` };
  const fighter = await fetchFighterBySlug(slug);
  if (!fighter) return { kind: 'notFound' };
  return { kind: 'found', fighter, canonicalPath: `/fighters/${slug}` };
});
