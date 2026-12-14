import { cache } from 'react';
import { unstable_cache } from 'next/cache';
import { fetchEventById, fetchFightsByEvent, fetchOrganizationById } from '@/data/lib/data';

// React cache() wrappers so a page and its generateMetadata share one query per request.

/** Events and organizations are addressed by their INT id; anything else is a 404 (not a SQL error). */
export function isValidDbId(value: string): boolean {
  return /^\d{1,9}$/.test(value);
}

export const getEvent = cache((id: string) => (isValidDbId(id) ? fetchEventById(id) : Promise.resolve(null)));
// The card is also kept in Next's Data Cache for a minute: each view used to
// re-read it from Neon. One minute keeps live results close to real time.
const EVENT_FIGHTS_CACHE_SECONDS = 60;
export const getEventFights = cache(
  unstable_cache((id: string) => fetchFightsByEvent(id), ['event-page-fights-v1'], {
    revalidate: EVENT_FIGHTS_CACHE_SECONDS,
  }),
);
export const getOrganization = cache((id: string) =>
  isValidDbId(id) ? fetchOrganizationById(id) : Promise.resolve(null),
);
