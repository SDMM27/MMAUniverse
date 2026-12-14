import { unstable_cache } from 'next/cache';
import { sql } from '@/data/lib/db';
import { resolveFighterIds } from '@/data/lib/fighter-redirect';
import {
    Organization,
    Event,
    Fighter,
    FightHistoryEntry,
    FightWithFighters,
    FightResultWithContext,
    Ranking,
    RankingWithFighter,
    NewsArticle,
    FighterRatingWithFighter,
    FightScoreSummary,
    QualityWin,
    SimulatorFighter,
  } from './definitions';
import { PRIORITY_ORGANIZATION_ABBREVIATION, prioritizeOrganization, selectHeadlineFightPerEvent } from './event-utils';
import { displayWeightClass } from './fight-utils';
import { combineProfiles, emptyProfile, type FinishMethod, type OutcomeProfile } from './rating/fight-outcome';
import { FIGHT_OUTCOME_MODEL } from './rating/fight-outcome-model';
import { emptyMatchupProfile, type MatchupProfile } from './rating/matchup-model';

async function loadOrganizations() {
    try {
      // Artificially delay a response for demo purposes.
      // Don't do this in production :)
  
      // console.log('Fetching revenue data...');
      // await new Promise((resolve) => setTimeout(resolve, 3000));
  
      const data = await sql<Organization>`SELECT * FROM organizations`;
  
      // console.log('Data fetch completed after 3 seconds.');
  
      return data.rows;
    } catch (error) {
      console.error('Database Error:', error);
      throw new Error('Failed to fetch revenue data.');
    }
  }

  async function loadEventsByOrg(orgId: string) {
    try {
      // Artificially delay a response for demo purposes.
      // Don't do this in production :)
  
      // console.log('Fetching revenue data...');
      // await new Promise((resolve) => setTimeout(resolve, 3000));
  
      const data = await sql<Event>`SELECT * FROM Events WHERE organization_id = ${orgId}`;

      // console.log('Data fetch completed after 3 seconds.');

      return data.rows;
    } catch (error) {
      console.error('Database Error:', error);
      throw new Error('Failed to fetch revenue data.');
    }
  }

async function loadAllEvents() {
  try {
    const data = await sql<Event & { organization_abbreviation: string }>`
      SELECT e.*, o.abbreviation AS organization_abbreviation
      FROM events e
      JOIN organizations o ON e.organization_id = o.id
      ORDER BY e.date ASC
    `;
    return data.rows;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch events.');
  }
}

export async function fetchOrganizationById(id: string) {
  try {
    const data = await sql<Organization>`SELECT * FROM organizations WHERE id = ${id}`;
    return data.rows[0] ?? null;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch organization.');
  }
}

export async function fetchEventById(id: string) {
  try {
    const data = await sql<Event & { organization_abbreviation: string }>`
      SELECT e.*, o.abbreviation AS organization_abbreviation
      FROM events e
      JOIN organizations o ON e.organization_id = o.id
      WHERE e.id = ${id}
    `;
    return data.rows[0] ?? null;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch event.');
  }
}

export async function fetchFightsByEvent(eventId: string) {
  try {
    const data = await sql<{
      id: number;
      event_id: number;
      fighter1_id: number;
      fighter2_id: number;
      fight_finished: boolean;
      winner_id: number | null;
      method: string;
      round: number;
      time: string;
      weight_class: string;
      is_main_event: boolean;
      is_title_fight: boolean;
      f1_id: number | null;
      f1_name: string | null;
      f1_image_url: string | null;
      f1_weight_class: string | null;
      f1_organization_id: number | null;
      f1_record: string | null;
      f1_ranking: number | null;
      f1_is_women: boolean | null;
      f1_nationality: string | null;
      f2_id: number | null;
      f2_name: string | null;
      f2_image_url: string | null;
      f2_weight_class: string | null;
      f2_organization_id: number | null;
      f2_record: string | null;
      f2_ranking: number | null;
      f2_is_women: boolean | null;
      f2_nationality: string | null;
    }>`
      SELECT
        f.id, f.event_id, f.fighter1_id, f.fighter2_id, f.fight_finished, f.winner_id, f.method, f.round, f.time, f.weight_class, f.is_main_event, f.is_title_fight,
        f1.id AS f1_id, f1.name AS f1_name, f1.image_url AS f1_image_url, f1.weight_class AS f1_weight_class, f1.organization_id AS f1_organization_id, f1.record AS f1_record, f1.ranking AS f1_ranking, f1.is_women AS f1_is_women, f1.nationality AS f1_nationality,
        f2.id AS f2_id, f2.name AS f2_name, f2.image_url AS f2_image_url, f2.weight_class AS f2_weight_class, f2.organization_id AS f2_organization_id, f2.record AS f2_record, f2.ranking AS f2_ranking, f2.is_women AS f2_is_women, f2.nationality AS f2_nationality
      FROM fights f
      LEFT JOIN fighters f1 ON f.fighter1_id = f1.id
      LEFT JOIN fighters f2 ON f.fighter2_id = f2.id
      WHERE f.event_id = ${eventId}
      ORDER BY f.is_main_event DESC, f.id ASC
    `;

    return data.rows.map((row) => ({
      id: row.id,
      event_id: row.event_id,
      fighter1_id: row.fighter1_id,
      fighter2_id: row.fighter2_id,
      fight_finished: row.fight_finished,
      winner_id: row.winner_id,
      method: row.method,
      round: row.round,
      time: row.time,
      weight_class: displayWeightClass(row.weight_class, row.f1_is_women || row.f2_is_women),
      is_main_event: row.is_main_event,
      is_title_fight: row.is_title_fight,
      fighter1: row.f1_id
        ? {
            id: row.f1_id,
            name: row.f1_name,
            image_url: row.f1_image_url,
            weight_class: displayWeightClass(row.f1_weight_class, row.f1_is_women),
            organization_id: row.f1_organization_id,
            record: row.f1_record,
            ranking: row.f1_ranking,
            nationality: row.f1_nationality,
          }
        : null,
      fighter2: row.f2_id
        ? {
            id: row.f2_id,
            name: row.f2_name,
            image_url: row.f2_image_url,
            weight_class: displayWeightClass(row.f2_weight_class, row.f2_is_women),
            organization_id: row.f2_organization_id,
            record: row.f2_record,
            ranking: row.f2_ranking,
            nationality: row.f2_nationality,
          }
        : null,
    })) as FightWithFighters[];
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch fights for event.');
  }
}

// Unpaginated full roster for the org hub's Fighters tab -- distinct from the
// paginated, searchable fetchFighters() below (which backs the global
// /fighters page and can't afford an unbounded SELECT at that table's
// scale). Mirrors fetchEventsByOrg's shape.
// "Flyweight" -> "Women's Flyweight" for a fighter known to be a woman (see displayWeightClass).
function withDisplayWeightClass<T extends Fighter>(fighter: T): T {
  return { ...fighter, weight_class: displayWeightClass(fighter.weight_class, fighter.is_women) ?? fighter.weight_class };
}

async function loadFightersByOrg(organizationId: string) {
  try {
    const data = await sql<Fighter & { organization_abbreviation: string }>`
      SELECT f.*, o.abbreviation AS organization_abbreviation
      FROM fighters f
      JOIN organizations o ON f.organization_id = o.id
      WHERE f.organization_id = ${organizationId}
      ORDER BY f.name ASC
    `;
    return data.rows.map(withDisplayWeightClass);
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch organization roster.');
  }
}

// Ordered by id ASC -- relies on the scraper's delete-then-reinsert-per-org
// strategy inserting rows in the order encountered on the page (division by
// division, champion then contenders 1-15), which reproduces the org's own
// display order for free. groupRankingsByWeightClass (data/lib/ranking-utils.ts)
// depends on that order.
async function loadRankingsByOrg(organizationId: string) {
  try {
    const data = await sql<RankingWithFighter>`
      SELECT r.*, f.image_url AS fighter_image_url, f.record AS fighter_record
      FROM rankings r
      LEFT JOIN fighters f ON r.fighter_id = f.id
      WHERE r.organization_id = ${organizationId}
      ORDER BY r.id ASC
    `;
    return data.rows;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch rankings.');
  }
}

// For the fighter detail page's ranking pill -- a fighter can hold more than
// one ranking row (weight class + Pound-for-Pound), so this returns all of
// them and lets the caller pick which to surface.
export async function fetchFighterRankings(fighterId: string) {
  try {
    const data = await sql<Ranking>`
      SELECT * FROM rankings WHERE fighter_id = ${fighterId} ORDER BY rank ASC
    `;
    return data.rows;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch fighter ranking.');
  }
}

// Backs the /rankings index -- only organizations that actually have ranking
// data get listed, so the orgs without a scraper yet don't show as empty
// tiles. The layout scales automatically as more orgs get scrapers later.
async function loadRankedOrganizations() {
  try {
    const data = await sql<Organization>`
      SELECT DISTINCT o.* FROM organizations o
      JOIN rankings r ON r.organization_id = o.id
      ORDER BY o.name ASC
    `;
    return data.rows;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch ranked organizations.');
  }
}

export async function fetchAllFighters() {
  try {
    const data = await sql<Fighter & { organization_abbreviation: string }>`
      SELECT f.*, o.abbreviation AS organization_abbreviation
      FROM fighters f
      JOIN organizations o ON f.organization_id = o.id
      ORDER BY f.name ASC
    `;
    return data.rows.map(withDisplayWeightClass);
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch fighters.');
  }
}

// Paginated, searchable fighters query for the /fighters page — fetchAllFighters()
// above loads the entire table and stays that way for the mobile API, which does
// its own client-side filtering, but the web page can't afford an unbounded
// SELECT once the fighters table grows into the thousands.
export async function fetchFighters({
  query = '',
  organizationId = null,
  page = 1,
  pageSize = 24,
}: {
  query?: string;
  organizationId?: number | null;
  page?: number;
  pageSize?: number;
}) {
  try {
    const offset = (page - 1) * pageSize;
    const likeTerm = `%${query}%`;

    // One card per real person: the scraper keeps a fighters row per organization (A.J. McKee
    // has a Bellator and a PFL row), so rows sharing a Sherdog URL (or, without one, a name)
    // collapse into the row of the organization they fought for most recently. With no
    // search, FightScore-ranked fighters come first (best score first), then everyone else
    // by most recent fight -- instead of an alphabetical list opening on "A.J. Agazarm".
    const today = new Date().toISOString().slice(0, 10);
    const data = await sql<Fighter & { organization_abbreviation: string; total_count: string }>`
      WITH last_fight AS (
        SELECT x.fighter_id, MAX(e.date) AS last_date
        FROM (SELECT fighter1_id AS fighter_id, event_id FROM fights UNION ALL SELECT fighter2_id, event_id FROM fights) x
        JOIN events e ON e.id = x.event_id
        WHERE e.date <= ${today}
        GROUP BY x.fighter_id
      ),
      score AS (
        -- Division score (champions at 100), P4P to break ties: the two P4P scales (men,
        -- women) aren't comparable, so ordering by P4P alone front-loaded the women's list.
        SELECT fighter_id, MAX(display_score) AS score, MAX(p4p_score) AS p4p
        FROM fighter_ratings WHERE is_ranking_eligible = true GROUP BY fighter_id
      ),
      people AS (
        SELECT DISTINCT ON (COALESCE(f.sherdog_url, LOWER(f.name)))
          f.*, o.abbreviation AS organization_abbreviation, lf.last_date, sc.score, sc.p4p
        FROM fighters f
        JOIN organizations o ON f.organization_id = o.id
        LEFT JOIN last_fight lf ON lf.fighter_id = f.id
        LEFT JOIN score sc ON sc.fighter_id = f.id
        WHERE (${query} = '' OR f.name ILIKE ${likeTerm})
          AND (${organizationId}::int IS NULL OR f.organization_id = ${organizationId})
        ORDER BY COALESCE(f.sherdog_url, LOWER(f.name)), lf.last_date DESC NULLS LAST, f.id
      )
      SELECT *, COUNT(*) OVER() AS total_count
      FROM people
      ORDER BY CASE WHEN ${query} = '' THEN score END DESC NULLS LAST,
               CASE WHEN ${query} = '' THEN p4p END DESC NULLS LAST,
               CASE WHEN ${query} = '' THEN last_date END DESC NULLS LAST, name ASC
      LIMIT ${pageSize} OFFSET ${offset}
    `;

    const total = data.rows.length > 0 ? Number(data.rows[0].total_count) : 0;
    return { fighters: data.rows.map(withDisplayWeightClass), total };
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch fighters.');
  }
}

export async function fetchFighterById(id: string) {
  try {
    const data = await sql<Fighter & { organization_abbreviation: string }>`
      SELECT f.*, o.abbreviation AS organization_abbreviation
      FROM fighters f
      JOIN organizations o ON f.organization_id = o.id
      WHERE f.id = ${id}
    `;
    return data.rows[0] ? withDisplayWeightClass(data.rows[0]) : null;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch fighter.');
  }
}

// The scraper stores one `fighters` row per organization a fighter has
// appeared in (same name + image_url, different id/organization_id), since
// each org's roster is scraped independently. A fighter who moved between
// orgs (e.g. Bellator -> UFC) therefore has several ids, and their fights
// are split across those ids' rows. To show a fighter's full history we
// first resolve every sibling id that represents the same real person.
// `sherdog_url` is included alongside name+image_url once a row has it
// (backfilled by data/scrapers/sync-fighter-history.ts) — it's a more
// reliable match than image_url, which can legitimately change between two
// independent scrapes if Sherdog swaps a fighter's photo.
export { resolveFighterIds };

// A fighter's page combines two independent sources:
//  - upcoming (not-yet-fought) bouts, still read from our own `fights`/`events`
//    tables — Sherdog's fight history table only ever lists completed fights,
//    so this is the one thing it can't give us.
//  - every completed fight, read from `fighter_fight_history` — scraped
//    directly off the fighter's own Sherdog page, so it's complete across
//    every organization Sherdog knows about, not just the ones we track. This
//    is what fixes a fighter having no history right after transferring into
//    a tracked org from one we've never scraped (see data/scrapers/parse.ts's
//    parseFighterFightHistory).
export async function fetchFighterFightHistory(fighterId: string) {
  try {
    const fighterIds = await resolveFighterIds(fighterId);

    const upcoming = await sql<{
      id: number;
      event_id: number;
      event_name: string;
      event_date: string;
      opponent_id: number | null;
      opponent_name: string | null;
      opponent_image_url: string | null;
    }>`
      SELECT
        f.id, f.event_id,
        e.name AS event_name, e.date AS event_date,
        opponent.id AS opponent_id, opponent.name AS opponent_name, opponent.image_url AS opponent_image_url
      FROM fights f
      JOIN events e ON f.event_id = e.id
      LEFT JOIN fighters opponent ON opponent.id = (
        CASE WHEN f.fighter1_id = ANY(${fighterIds}) THEN f.fighter2_id ELSE f.fighter1_id END
      )
      WHERE (f.fighter1_id = ANY(${fighterIds}) OR f.fighter2_id = ANY(${fighterIds}))
        AND f.fight_finished = false
      ORDER BY e.date ASC
    `;

    const history = await sql<{
      id: number;
      opponent_name: string;
      opponent_sherdog_url: string | null;
      event_name: string;
      event_date: string | null;
      event_sherdog_url: string | null;
      event_id: number | null;
      opponent_id: number | null;
      result: string;
      method: string | null;
      referee: string | null;
      round: number | null;
      time: string | null;
    }>`
      SELECT
        fhh.id, fhh.opponent_name, fhh.opponent_sherdog_url, fhh.event_name, fhh.event_date, fhh.event_sherdog_url,
        fhh.result, fhh.method, fhh.referee, fhh.round, fhh.time,
        (
          SELECT e.id FROM events e WHERE e.name = fhh.event_name ORDER BY e.id ASC LIMIT 1
        ) AS event_id,
        (
          SELECT fi.id FROM fighters fi
          WHERE fhh.opponent_sherdog_url IS NOT NULL AND fi.sherdog_url = fhh.opponent_sherdog_url
          ORDER BY fi.id ASC LIMIT 1
        ) AS opponent_id
      FROM fighter_fight_history fhh
      WHERE fhh.fighter_id = ANY(${fighterIds})
      ORDER BY fhh.event_date DESC NULLS LAST
    `;

    // Sibling fighter rows above share the exact same Sherdog page, so their
    // fighter_fight_history rows are identical — de-dupe by the natural
    // (event, opponent) key rather than showing the same fight twice.
    const seen = new Set<string>();
    const dedupedHistory = history.rows.filter((row) => {
      const key = `${row.event_name}::${row.opponent_name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const upcomingEntries: FightHistoryEntry[] = upcoming.rows.map((row) => ({
      id: `upcoming-${row.id}`,
      event_id: row.event_id,
      event_name: row.event_name,
      event_date: row.event_date,
      event_sherdog_url: null,
      opponent_id: row.opponent_id,
      opponent_name: row.opponent_name,
      opponent_image_url: row.opponent_image_url,
      opponent_sherdog_url: null,
      result: 'upcoming',
      method: null,
      referee: null,
      round: null,
      time: null,
    }));

    const historyEntries: FightHistoryEntry[] = dedupedHistory.map((row) => ({
      id: `history-${row.id}`,
      // Matched by name against our own `events` table (same natural key
      // getEventIdByName/dedupe-seed-duplicates.ts use elsewhere) — a
      // fighter_fight_history row for an event we already track (e.g. it was
      // synced in while upcoming and has since happened) should still link to
      // our internal event page, not fall through to Sherdog.
      event_id: row.event_id,
      event_name: row.event_name,
      event_date: row.event_date ?? '',
      event_sherdog_url: row.event_sherdog_url,
      // Matched by opponent_sherdog_url against fighters.sherdog_url — see
      // the FightHistoryEntry doc comment in definitions.ts for why this is
      // preferred over matching on opponent_name.
      opponent_id: row.opponent_id,
      opponent_name: row.opponent_name,
      opponent_image_url: null,
      opponent_sherdog_url: row.opponent_sherdog_url,
      result: (row.result as FightHistoryEntry['result']) ?? 'draw',
      method: row.method,
      referee: row.referee,
      round: row.round,
      time: row.time,
    }));

    return [...upcomingEntries, ...historyEntries];
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch fight history.');
  }
}

export async function fetchRecentFinishedFights(limit: number) {
  try {
    // Widened pool of raw fights (not events) so that, after
    // selectHeadlineFightPerEvent below collapses it to one fight per event,
    // enough distinct events survive — a single card can have a dozen-plus
    // finished fights, which would otherwise starve the reduction — while
    // still leaving prioritizeOrganization recent-but-not-UFC alternatives
    // to compare against. See
    // docs/superpowers/specs/2026-09-04-home-recent-results-headline-fight-design.md.
    const POOL_SIZE = 60;
    const poolLimit = Math.max(POOL_SIZE, limit);

    const data = await sql<{
      id: number;
      event_id: number;
      fighter1_id: number;
      fighter2_id: number;
      fight_finished: boolean;
      winner_id: number | null;
      method: string;
      round: number;
      time: string;
      weight_class: string;
      is_main_event: boolean;
      event_name: string;
      event_date: string;
      organization_abbreviation: string;
      f1_id: number | null;
      f1_name: string | null;
      f1_image_url: string | null;
      f1_weight_class: string | null;
      f1_organization_id: number | null;
      f1_record: string | null;
      f1_ranking: number | null;
      f1_is_women: boolean | null;
      f2_id: number | null;
      f2_name: string | null;
      f2_image_url: string | null;
      f2_weight_class: string | null;
      f2_organization_id: number | null;
      f2_record: string | null;
      f2_ranking: number | null;
      f2_is_women: boolean | null;
    }>`
      SELECT
        f.id, f.event_id, f.fighter1_id, f.fighter2_id, f.fight_finished, f.winner_id, f.method, f.round, f.time, f.weight_class, f.is_main_event,
        e.name AS event_name, e.date AS event_date,
        o.abbreviation AS organization_abbreviation,
        f1.id AS f1_id, f1.name AS f1_name, f1.image_url AS f1_image_url, f1.weight_class AS f1_weight_class, f1.organization_id AS f1_organization_id, f1.record AS f1_record, f1.ranking AS f1_ranking, f1.is_women AS f1_is_women,
        f2.id AS f2_id, f2.name AS f2_name, f2.image_url AS f2_image_url, f2.weight_class AS f2_weight_class, f2.organization_id AS f2_organization_id, f2.record AS f2_record, f2.ranking AS f2_ranking, f2.is_women AS f2_is_women
      FROM fights f
      JOIN events e ON f.event_id = e.id
      JOIN organizations o ON e.organization_id = o.id
      LEFT JOIN fighters f1 ON f.fighter1_id = f1.id
      LEFT JOIN fighters f2 ON f.fighter2_id = f2.id
      WHERE f.fight_finished = true
      ORDER BY e.date DESC
      LIMIT ${poolLimit}
    `;

    const mapped = data.rows.map((row) => ({
      id: row.id,
      event_id: row.event_id,
      fighter1_id: row.fighter1_id,
      fighter2_id: row.fighter2_id,
      fight_finished: row.fight_finished,
      winner_id: row.winner_id,
      method: row.method,
      round: row.round,
      time: row.time,
      weight_class: displayWeightClass(row.weight_class, row.f1_is_women || row.f2_is_women),
      is_main_event: row.is_main_event,
      event_name: row.event_name,
      event_date: row.event_date,
      organization_abbreviation: row.organization_abbreviation,
      fighter1: row.f1_id
        ? {
            id: row.f1_id,
            name: row.f1_name,
            image_url: row.f1_image_url,
            weight_class: displayWeightClass(row.f1_weight_class, row.f1_is_women),
            organization_id: row.f1_organization_id,
            record: row.f1_record,
            ranking: row.f1_ranking,
          }
        : null,
      fighter2: row.f2_id
        ? {
            id: row.f2_id,
            name: row.f2_name,
            image_url: row.f2_image_url,
            weight_class: displayWeightClass(row.f2_weight_class, row.f2_is_women),
            organization_id: row.f2_organization_id,
            record: row.f2_record,
            ranking: row.f2_ranking,
          }
        : null,
    })) as FightResultWithContext[];

    return prioritizeOrganization(selectHeadlineFightPerEvent(mapped), PRIORITY_ORGANIZATION_ABBREVIATION).slice(0, limit);
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch recent finished fights.');
  }
}

// Paginated news feed for the public /api/news route -- mirrors fetchFighters'
// pagination convention above.
export async function fetchNewsArticles({
  organizationId = null,
  page = 1,
  pageSize = 20,
}: {
  organizationId?: number | null;
  page?: number;
  pageSize?: number;
} = {}) {
  try {
    const offset = (page - 1) * pageSize;

    const data = await sql<NewsArticle & { organization_abbreviation: string | null; total_count: string }>`
      SELECT n.*, o.abbreviation AS organization_abbreviation, COUNT(*) OVER() AS total_count
      FROM news_articles n
      LEFT JOIN organizations o ON n.org_id = o.id
      WHERE (${organizationId}::int IS NULL OR n.org_id = ${organizationId})
      ORDER BY n.published_at DESC
      LIMIT ${pageSize} OFFSET ${offset}
    `;

    const total = data.rows.length > 0 ? Number(data.rows[0].total_count) : 0;
    return { articles: data.rows, total };
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch news articles.');
  }
}

// FightScore — see docs/superpowers/specs/2026-09-14-fighter-rating-algorithm-design.md
// and data/scripts/compute-fighter-ratings.ts, which populates these tables.
// UFC-only (organization_id = 1 implicitly, via fighter_fight_stats' own scope).

// Every ranking query below also returns the fighter's position on the same
// list the previous week, for the week-over-week arrows (previous_rank / previous_week,
// data/lib/rating/weekly-trend.ts): `prev` is the most recent
// fighter_rating_snapshots week BEFORE the latest one -- the latest being the
// snapshot of what the lists show now -- so previous_week stays NULL until two
// weekly runs exist.

// Top `perDivision` by display_score in each weight class (plus the
// champion, even if their own score falls outside that top slice -- rare,
// but matches the official /rankings page's "champion always shown"
// convention). Unlike the official rankings (capped at 15 by the org
// itself), fighter_ratings has every fighter with at least one rated fight
// per division -- several hundred in the deeper ones -- so an unbounded
// fetch would dump the entire roster onto one page instead of a rankings
// list. Ordered by weight_class then display_score DESC -- the page groups
// by weight_class (groupFighterRatingsByWeightClass,
// data/lib/rating/order-division.ts) and re-orders each group through
// orderDivisionWithChampionPinned before display.
async function loadAllFighterRatings(perDivision: number = 15) {
  try {
    const data = await sql<FighterRatingWithFighter>`
      WITH prev AS (SELECT MAX(week_start) AS week FROM fighter_rating_snapshots WHERE week_start < (SELECT MAX(week_start) FROM fighter_rating_snapshots))
      SELECT fr.*, f.name AS fighter_name, f.image_url AS fighter_image_url, f.nationality AS fighter_nationality,
        s.rank AS previous_rank, prev.week::text AS previous_week
      FROM (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY weight_class ORDER BY display_score DESC) AS rn
        FROM fighter_ratings
        WHERE is_ranking_eligible = true
      ) fr
      JOIN fighters f ON f.id = fr.fighter_id
      CROSS JOIN prev
      LEFT JOIN fighter_rating_snapshots s ON s.week_start = prev.week AND s.list = fr.weight_class AND s.fighter_id = fr.fighter_id
      WHERE fr.rn <= ${perDivision} OR fr.is_champion = true
      ORDER BY fr.weight_class ASC, fr.display_score DESC
    `;
    return data.rows;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch fighter ratings.');
  }
}

// A single fighter's rating row(s) -- more than one only if they've fought
// across multiple weight classes we've computed separate FightScores for.
// `division_rank` is the fighter's plain score-order position in that
// division (1 = highest raw display_score) -- independent of the champion-
// pinning display convention the ranking page applies (orderDivisionWithChampionPinned),
// which is a list-page presentation choice, not a fact about this fighter.
// Counted among ranking-eligible fighters only (inactive fighters don't
// occupy ranks); meaningless for an ineligible row, which the UI labels as
// inactive instead.
export async function fetchFighterRatingsByFighterId(fighterId: string) {
  try {
    const data = await sql<FighterRatingWithFighter & { division_rank: string }>`
      SELECT fr.*, f.name AS fighter_name, f.image_url AS fighter_image_url, f.nationality AS fighter_nationality,
        (SELECT COUNT(*) + 1 FROM fighter_ratings fr2 WHERE fr2.weight_class = fr.weight_class AND fr2.is_ranking_eligible = true AND fr2.display_score > fr.display_score) AS division_rank
      FROM fighter_ratings fr
      JOIN fighters f ON f.id = fr.fighter_id
      WHERE fr.fighter_id = ${fighterId}
      ORDER BY fr.display_score DESC
    `;
    return data.rows;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch fighter rating.');
  }
}

// The headline numbers next to the ranking: how many fighters are currently
// ranked (ranking-eligible), across how many divisions, and when the weekly
// recompute (data/scripts/compute-fighter-ratings.ts) last ran.
async function loadFightScoreSummary() {
  try {
    const data = await sql<FightScoreSummary>`
      SELECT COUNT(*) FILTER (WHERE is_ranking_eligible) AS ranked_count,
             COUNT(DISTINCT weight_class) AS division_count,
             MAX(updated_at) AS updated_at
      FROM fighter_ratings
    `;
    return data.rows[0];
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch the FightScore summary.');
  }
}

// Pound-for-Pound, split by gender (weight_class starting with "Women's").
// Since FightScore v2 (2026-09-22) it sorts by p4p_score -- one common 0-100
// scale across divisions, built from the fighter's single Glicko rating (see
// docs/superpowers/specs/2026-09-22-fightscore-glicko-design.md) -- and
// returns it AS display_score, so the P4P components keep reading
// display_score unchanged (a division's display_score would put every
// champion at 100). COALESCE falls back to the per-division score for rows
// not recomputed since the column was added. DISTINCT ON (fighter_id): one
// row per fighter, their champion row first if they hold a belt (the rating
// is the same on every row). ml_win_probability only breaks exact ties.
async function loadTopPoundForPound(limit: number) {
  try {
    const [men, women] = await Promise.all([
      sql<FighterRatingWithFighter>`
        WITH prev AS (SELECT MAX(week_start) AS week FROM fighter_rating_snapshots WHERE week_start < (SELECT MAX(week_start) FROM fighter_rating_snapshots))
        SELECT best.*, s.rank AS previous_rank, prev.week::text AS previous_week FROM (
          SELECT DISTINCT ON (fr.fighter_id)
            fr.id, fr.fighter_id, fr.weight_class, fr.points, fr.rating_deviation,
            COALESCE(fr.p4p_score, fr.display_score) AS display_score, fr.p4p_score,
            fr.ml_win_probability, fr.current_streak, fr.is_former_champion, fr.style_archetype, fr.fights_rated,
            fr.last_fight_date, fr.is_champion, fr.is_ranking_eligible, fr.updated_at,
            f.name AS fighter_name, f.image_url AS fighter_image_url, f.nationality AS fighter_nationality
          FROM fighter_ratings fr
          JOIN fighters f ON f.id = fr.fighter_id
          WHERE fr.weight_class NOT LIKE 'Women''s%' AND fr.is_ranking_eligible = true
          ORDER BY fr.fighter_id, fr.is_champion DESC, fr.display_score DESC
        ) best
        CROSS JOIN prev
        LEFT JOIN fighter_rating_snapshots s ON s.week_start = prev.week AND s.list = 'P4P' AND s.fighter_id = best.fighter_id
        ORDER BY best.display_score DESC, best.ml_win_probability DESC NULLS LAST
        LIMIT ${limit}
      `,
      sql<FighterRatingWithFighter>`
        WITH prev AS (SELECT MAX(week_start) AS week FROM fighter_rating_snapshots WHERE week_start < (SELECT MAX(week_start) FROM fighter_rating_snapshots))
        SELECT best.*, s.rank AS previous_rank, prev.week::text AS previous_week FROM (
          SELECT DISTINCT ON (fr.fighter_id)
            fr.id, fr.fighter_id, fr.weight_class, fr.points, fr.rating_deviation,
            COALESCE(fr.p4p_score, fr.display_score) AS display_score, fr.p4p_score,
            fr.ml_win_probability, fr.current_streak, fr.is_former_champion, fr.style_archetype, fr.fights_rated,
            fr.last_fight_date, fr.is_champion, fr.is_ranking_eligible, fr.updated_at,
            f.name AS fighter_name, f.image_url AS fighter_image_url, f.nationality AS fighter_nationality
          FROM fighter_ratings fr
          JOIN fighters f ON f.id = fr.fighter_id
          WHERE fr.weight_class LIKE 'Women''s%' AND fr.is_ranking_eligible = true
          ORDER BY fr.fighter_id, fr.is_champion DESC, fr.display_score DESC
        ) best
        CROSS JOIN prev
        LEFT JOIN fighter_rating_snapshots s ON s.week_start = prev.week AND s.list = 'Women''s P4P' AND s.fighter_id = best.fighter_id
        ORDER BY best.display_score DESC, best.ml_win_probability DESC NULLS LAST
        LIMIT ${limit}
      `,
    ]);
    return { men: men.rows, women: women.rows };
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch pound-for-pound rankings.');
  }
}

// Every currently ranking-eligible fighter, once each (their champion row if
// they hold a belt, else their highest division score), with the Glicko
// rating and deviation the fight simulator (/simulateur) predicts from. The
// simulator works client-side from this list so picking a fighter is instant.
// NUMERIC columns come back as strings -- coerced to numbers here.
async function loadSimulatorFighters() {
  try {
    const data = await sql<{
      fighter_id: number;
      fighter_name: string;
      fighter_image_url: string | null;
      fighter_nationality: string | null;
      weight_class: string;
      points: string;
      rating_deviation: string | null;
      is_champion: boolean;
      current_streak: number;
      height_cm: number | null;
      reach_cm: number | null;
      record: string | null;
      age: string | null;
    }>`
      SELECT DISTINCT ON (fr.fighter_id)
        fr.fighter_id, f.name AS fighter_name, f.image_url AS fighter_image_url, f.nationality AS fighter_nationality,
        fr.weight_class, fr.points, fr.rating_deviation, fr.is_champion, fr.current_streak,
        f.height_cm, f.reach_cm, f.record,
        (CURRENT_DATE - f.birth_date) / 365.25 AS age
      FROM fighter_ratings fr
      JOIN fighters f ON f.id = fr.fighter_id
      WHERE fr.is_ranking_eligible = true AND fr.rating_deviation IS NOT NULL
      ORDER BY fr.fighter_id, fr.is_champion DESC, fr.display_score DESC
    `;
    const [profiles, careers] = await Promise.all([fetchOutcomeProfiles(), fetchMatchupCareers()]);
    return data.rows
      .map((row): SimulatorFighter => ({
        outcome_profile: profiles.get(row.fighter_id) ?? emptyProfile(),
        matchup_profile: {
          ...(careers.get(row.fighter_id) ?? emptyMatchupProfile()),
          age: row.age == null ? null : Number(row.age),
          reachCm: row.reach_cm == null ? null : Number(row.reach_cm),
        },
        fighter_id: row.fighter_id,
        fighter_name: row.fighter_name,
        fighter_image_url: row.fighter_image_url,
        fighter_nationality: row.fighter_nationality,
        weight_class: row.weight_class,
        rating: Number(row.points),
        rd: Number(row.rating_deviation),
        is_champion: row.is_champion,
        current_streak: row.current_streak,
        height_cm: row.height_cm ?? null,
        reach_cm: row.reach_cm ?? null,
        record: row.record ?? null,
        age: row.age == null ? null : Number(row.age),
      }))
      .sort((a, b) => b.rating - a.rating);
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch simulator fighters.');
  }
}

// Every rated fighter's UFC career sums for the simulator's matchup layer
// (data/lib/rating/matchup-model.ts): the same columns, and the same fight
// length as fightMinutes(), that `npm run tune:matchup` replays fight by
// fight. No contests and draws count, as in the replay.
async function fetchMatchupCareers(): Promise<Map<number, MatchupProfile>> {
  const data = await sql<{
    fighter_id: number;
    minutes: string;
    landed: string;
    absorbed: string;
    control: string;
    controlled: string;
    knockdowns_absorbed: string;
    months_since_last_fight: string;
  }>`
    WITH rated AS (SELECT DISTINCT fighter_id FROM fighter_ratings WHERE is_ranking_eligible = true),
    fights AS (
      SELECT s.fighter_id, s.event_date, s.sig_strikes_landed, s.control_time_seconds,
        o.sig_strikes_landed AS opp_landed, o.control_time_seconds AS opp_control, o.knockdowns AS opp_knockdowns,
        GREATEST(0.5, (COALESCE(s.finish_round, 3) - 1) * 5
          + COALESCE(NULLIF(split_part(s.finish_time, ':', 1), '')::numeric, 5)
          + COALESCE(NULLIF(split_part(s.finish_time, ':', 2), '')::numeric, 0) / 60) AS minutes
      FROM fighter_fight_stats s
      JOIN rated r ON r.fighter_id = s.fighter_id
      JOIN fighter_fight_stats o ON o.ufcstats_fight_url = s.ufcstats_fight_url AND o.fighter_id <> s.fighter_id
      WHERE s.event_date IS NOT NULL
    )
    SELECT fighter_id, SUM(minutes) AS minutes, SUM(sig_strikes_landed) AS landed, SUM(opp_landed) AS absorbed,
      COALESCE(SUM(control_time_seconds), 0) AS control, COALESCE(SUM(opp_control), 0) AS controlled,
      SUM(opp_knockdowns) AS knockdowns_absorbed, (CURRENT_DATE - MAX(event_date)::date) / 30.44 AS months_since_last_fight
    FROM fights GROUP BY fighter_id
  `;
  return new Map(
    data.rows.map((row) => [
      row.fighter_id,
      {
        ...emptyMatchupProfile(),
        monthsSinceLastFight: Number(row.months_since_last_fight),
        ufcMinutes: Number(row.minutes),
        sigStrikesLanded: Number(row.landed),
        sigStrikesAbsorbed: Number(row.absorbed),
        controlSeconds: Number(row.control),
        controlledSeconds: Number(row.controlled),
        knockdownsAbsorbed: Number(row.knockdowns_absorbed),
      },
    ]),
  );
}

// How every rated fighter's past fights ended, for the simulator's method and
// round model: UFC fights from UFCStats, other organizations from Sherdog
// (whose UFC entries are skipped, UFCStats already has them), counted at the
// tuned externalWeight. Grouped in SQL so only a few rows per fighter come back;
// the method classes mirror classifyMethod.
async function fetchOutcomeProfiles(): Promise<Map<number, OutcomeProfile>> {
  const data = await sql<{ fighter_id: number; src: 'ufc' | 'ext'; won: boolean; method: FinishMethod; n: string; round_n: string; round_sum: string | null }>`
    WITH rated AS (SELECT DISTINCT fighter_id FROM fighter_ratings WHERE is_ranking_eligible = true),
    fights AS (
      SELECT s.fighter_id, 'ufc' AS src, s.result, s.method, s.finish_round AS round
      FROM fighter_fight_stats s JOIN rated r ON r.fighter_id = s.fighter_id
      UNION ALL
      SELECT h.fighter_id, 'ext', h.result, h.method, h.round
      FROM fighter_fight_history h JOIN rated r ON r.fighter_id = h.fighter_id
      WHERE h.event_name !~* '^UFC'
    ),
    classified AS (
      SELECT fighter_id, src, result = 'win' AS won, round,
        CASE WHEN method ~* '^(Technical )?Decision' THEN 'dec'
             WHEN method ~* '^(Technical )?Submission' THEN 'sub'
             WHEN method ~* '^T?KO' OR method ~* 'Doctor' THEN 'ko' END AS method
      FROM fights WHERE result IN ('win', 'loss')
    )
    SELECT fighter_id, src, won, method, COUNT(*) AS n,
      COUNT(round) FILTER (WHERE method <> 'dec' AND round > 0) AS round_n,
      SUM(round) FILTER (WHERE method <> 'dec' AND round > 0) AS round_sum
    FROM classified WHERE method IS NOT NULL
    GROUP BY fighter_id, src, won, method
  `;
  const raw = new Map<number, { ufc: OutcomeProfile; ext: OutcomeProfile }>();
  for (const row of data.rows) {
    if (!raw.has(row.fighter_id)) raw.set(row.fighter_id, { ufc: emptyProfile(), ext: emptyProfile() });
    const profile = raw.get(row.fighter_id)![row.src];
    (row.won ? profile.wins : profile.losses)[row.method] += Number(row.n);
    const finishes = row.won ? profile.finishWins : profile.finishLosses;
    finishes.count += Number(row.round_n);
    finishes.roundSum += Number(row.round_sum ?? 0);
  }
  const { externalWeight } = FIGHT_OUTCOME_MODEL.params;
  return new Map(Array.from(raw).map(([id, { ufc, ext }]) => [id, combineProfiles(ufc, ext, externalWeight)]));
}

// Surfaces the "adversaire bien classé" signal explicitly on the fighter/
// methodology page rather than leaving it implicit in the point-flow math
// (per user feedback) -- this fighter's wins, ordered by how many points
// their opponent had going in, so the most impressive wins (by the
// algorithm's own reckoning) surface first.
export async function fetchQualityWinsByFighterId(fighterId: string, limit: number = 5) {
  try {
    const data = await sql<QualityWin>`
      SELECT frh.*, ffs.opponent_name, ffs.event_name, ffs.event_date
      FROM fighter_rating_history frh
      JOIN fighter_fight_stats ffs ON ffs.id = frh.fighter_fight_stats_id
      WHERE frh.fighter_id = ${fighterId} AND ffs.result = 'win'
      ORDER BY frh.opponent_points_before DESC NULLS LAST
      LIMIT ${limit}
    `;
    return data.rows;
  } catch (error) {
    console.error('Database Error:', error);
    throw new Error('Failed to fetch quality wins.');
  }
}

// Data Cache wrappers for the heavy reads every visitor (and crawler) shares.
// Every page is force-dynamic, so without these each hit re-downloaded whole
// tables from Neon: the home page alone pulled every event (twice, via
// fetchNextMainEventPrefill) and every rated fighter's simulator profile.
// That egress used up Neon's monthly public network transfer on 2026-11-17.
// The data only moves when the GitHub Actions syncs write (daily, every 30
// minutes on event days, weekly for FightScore), so a few minutes of
// staleness is invisible; live fight results come from fetchFightsByEvent,
// uncached here (the event page caches it for one minute, see page-data.ts).
// Arguments are part of the cache key.
const FIVE_MINUTES = 5 * 60;
const ONE_HOUR = 60 * 60;

export const fetchOrganizations = unstable_cache(loadOrganizations, ['organizations-v1'], { revalidate: ONE_HOUR });
export const fetchRankedOrganizations = unstable_cache(loadRankedOrganizations, ['ranked-organizations-v1'], { revalidate: ONE_HOUR });
export const fetchAllEvents = unstable_cache(loadAllEvents, ['all-events-v1'], { revalidate: FIVE_MINUTES });
export const fetchEventsByOrg = unstable_cache(loadEventsByOrg, ['events-by-org-v1'], { revalidate: FIVE_MINUTES });
export const fetchFightersByOrg = unstable_cache(loadFightersByOrg, ['fighters-by-org-v1'], { revalidate: ONE_HOUR });
export const fetchRankingsByOrg = unstable_cache(loadRankingsByOrg, ['rankings-by-org-v1'], { revalidate: ONE_HOUR });
export const fetchAllFighterRatings = unstable_cache(loadAllFighterRatings, ['all-fighter-ratings-v1'], { revalidate: ONE_HOUR });
export const fetchFightScoreSummary = unstable_cache(loadFightScoreSummary, ['fightscore-summary-v1'], { revalidate: ONE_HOUR });
export const fetchTopPoundForPound = unstable_cache(loadTopPoundForPound, ['top-p4p-v1'], { revalidate: ONE_HOUR });
export const fetchSimulatorFighters = unstable_cache(loadSimulatorFighters, ['simulator-fighters-v1'], { revalidate: ONE_HOUR });
