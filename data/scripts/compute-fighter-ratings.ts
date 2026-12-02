// data/scripts/compute-fighter-ratings.ts
//
// Batch computation for FightScore -- see docs/superpowers/specs/
// 2026-09-14-fighter-rating-algorithm-design.md. Reads every UFC fighter's
// fighter_fight_stats + fighter_fight_round_stats from Neon, groups fights
// into divisions (normalizeWeightClass), builds each fighter's single Glicko
// rating across every division (simulateCareerRatings -- FightScore v2, see
// docs/superpowers/specs/2026-09-22-fightscore-glicko-design.md), turns it
// into per-division and pound-for-pound 0-100 scores (display-scores.ts),
// labels each fighter's style archetype (style-archetype.ts), and
// upserts fighter_ratings + fighter_rating_history. The v1 per-division point
// flow (simulateDivisionRatings) still runs, only to feed the win predictor
// (trained on its points) and the per-division streak / former-champion /
// fight-count fields. I/O orchestration, not unit tested -- same
// rationale as sync-fighter-stats.ts etc. Run with `npm run compute:ratings`.
//
// KNOWN LIMITATION as of 2026-09-14: `rankings` (the official UFC rankings
// table) currently has zero rank=0 rows for any real division -- a separate,
// already-flagged bug in sync-ufc-rankings.ts (see the "Fix
// sync-ufc-rankings duplicate-rank crash" task) has left it half-populated.
// `is_champion` will come out false for every fighter until that's fixed
// and re-synced -- re-running this script afterward (idempotent) picks up
// champions correctly with no other changes needed.
import fs from 'node:fs';
import path from 'node:path';
import { neon } from '@neondatabase/serverless';
import { computeDominanceScore, type FightStatsSide, type RoundStatsSide } from '../lib/rating/dominance-score';
import { normalizeWeightClass } from '../lib/rating/normalize-weight-class';
import { simulateDivisionRatings, type DivisionFightInput, type DivisionNoResultInput } from '../lib/rating/simulate-division';
import { simulateCareerRatings, ratingAsOf, type CareerFightInput, type CareerNoResultInput } from '../lib/rating/simulate-career';
import { resultsOnlyCareerInputs, type ResultOnlyFightRow } from '../lib/rating/results-only-fights';
import { conservativeRating, DEFAULT_GLICKO_PARAMS } from '../lib/rating/glicko-rating';
import { loadProspectPrior } from './prospect-data';
import { homeDivision, isEligibleInDivision, divisionDisplayScores, poundForPoundScores, capChallengersBelowChampion } from '../lib/rating/display-scores';
import { classifyStyles, decayedTotals, type StyleSample } from '../lib/rating/style-archetype';
import { ufcStatsMethod } from '../lib/analytics';
import { predictProbability } from '../lib/rating/logistic-regression';
import { loadWinPredictor } from '../lib/rating/win-predictor-model';
import { poundForPoundList, weekStartIso } from '../lib/rating/weekly-trend';
import {
  replayDivision,
  styleSampleFromRow,
  toMatchupProfile,
  averageMatchupProfiles,
  buildMatchupFeaturesFromProfiles,
  minutesFought,
  type ReplayFight,
} from '../lib/rating/win-predictor-features';

function loadEnvLocal() {
  const envPath = path.resolve('.env.local');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvLocal();
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL not set (expected in .env.local)');
  process.exit(1);
}
const sql = neon(process.env.DATABASE_URL);

const WIN_PREDICTOR_PATH = path.resolve('data/ml-models/win-predictor.json');

async function ensureSchema() {
  await sql`
    CREATE TABLE IF NOT EXISTS fighter_ratings (
      id SERIAL PRIMARY KEY,
      fighter_id INT NOT NULL REFERENCES fighters(id) ON DELETE CASCADE,
      weight_class VARCHAR(100) NOT NULL,
      points NUMERIC NOT NULL,
      display_score NUMERIC NOT NULL,
      current_streak INT NOT NULL DEFAULT 0,
      is_former_champion BOOLEAN NOT NULL DEFAULT false,
      style_archetype VARCHAR(100),
      fights_rated INT NOT NULL DEFAULT 0,
      last_fight_date VARCHAR(255),
      is_champion BOOLEAN NOT NULL DEFAULT false,
      updated_at TIMESTAMP NOT NULL DEFAULT now(),
      UNIQUE (fighter_id, weight_class)
    );
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS fighter_rating_history (
      id SERIAL PRIMARY KEY,
      fighter_id INT NOT NULL REFERENCES fighters(id) ON DELETE CASCADE,
      weight_class VARCHAR(100) NOT NULL,
      fighter_fight_stats_id INT REFERENCES fighter_fight_stats(id),
      points_before NUMERIC NOT NULL,
      points_after NUMERIC NOT NULL,
      opponent_points_before NUMERIC,
      dominance_score NUMERIC NOT NULL,
      dominance_estimated BOOLEAN NOT NULL DEFAULT false,
      computed_at TIMESTAMP NOT NULL DEFAULT now()
    );
  `;
  // Added 2026-09-17 -- see data/lib/rating/ranking-eligibility.ts.
  await sql`ALTER TABLE fighter_ratings ADD COLUMN IF NOT EXISTS is_ranking_eligible BOOLEAN NOT NULL DEFAULT true`;
  // Added 2026-09-21 -- see data/lib/rating/win-predictor-features.ts.
  await sql`ALTER TABLE fighter_ratings ADD COLUMN IF NOT EXISTS ml_win_probability NUMERIC`;
  // Added 2026-09-22 (FightScore v2): `points` now holds the Glicko rating R.
  await sql`ALTER TABLE fighter_ratings ADD COLUMN IF NOT EXISTS rating_deviation NUMERIC`;
  await sql`ALTER TABLE fighter_ratings ADD COLUMN IF NOT EXISTS p4p_score NUMERIC`;
  // Added 2026-09-23 -- week-over-week movement, see data/lib/rating/weekly-trend.ts.
  // `list` is a weight_class, or poundForPoundList(...) for P4P; `rank` is the
  // position shown on that list (a division's champion 0, contenders from 1).
  await sql`
    CREATE TABLE IF NOT EXISTS fighter_rating_snapshots (
      week_start DATE NOT NULL,
      list VARCHAR(100) NOT NULL,
      fighter_id INT NOT NULL REFERENCES fighters(id) ON DELETE CASCADE,
      rank INT NOT NULL,
      score NUMERIC NOT NULL,
      PRIMARY KEY (week_start, list, fighter_id)
    );
  `;
}

// Snapshots this week's lists from the just-written fighter_ratings, with the
// same orderings the pages use: orderDivisionWithChampionPinned for divisions
// (champion first, then display_score) and fetchTopPoundForPound for P4P
// (one row per fighter, champion row first; p4p_score, then ml_win_probability).
// Replaces this week's snapshot if the job is rerun (manual dispatch).
async function writeWeeklySnapshot(weekStart: string) {
  await sql`DELETE FROM fighter_rating_snapshots WHERE week_start = ${weekStart}`;
  await sql`
    INSERT INTO fighter_rating_snapshots (week_start, list, fighter_id, rank, score)
    SELECT ${weekStart}::date, weight_class, fighter_id,
      (ROW_NUMBER() OVER (PARTITION BY weight_class ORDER BY is_champion DESC, display_score DESC)
        - CASE WHEN bool_or(is_champion) OVER (PARTITION BY weight_class) THEN 1 ELSE 0 END)::int,
      display_score
    FROM fighter_ratings
    WHERE is_ranking_eligible = true
  `;
  for (const women of [false, true]) {
    await sql`
      INSERT INTO fighter_rating_snapshots (week_start, list, fighter_id, rank, score)
      SELECT ${weekStart}::date, ${poundForPoundList(women)}, fighter_id,
        ROW_NUMBER() OVER (ORDER BY score DESC, ml_win_probability DESC NULLS LAST)::int, score
      FROM (
        SELECT DISTINCT ON (fighter_id) fighter_id, COALESCE(p4p_score, display_score) AS score, ml_win_probability
        FROM fighter_ratings
        WHERE is_ranking_eligible = true AND (weight_class LIKE 'Women''s%') = ${women}
        ORDER BY fighter_id, is_champion DESC, display_score DESC
      ) best
    `;
  }
}

type StatsRow = {
  id: number;
  fighter_id: number;
  fighter_name: string;
  opponent_name: string;
  event_date: string | null;
  ufcstats_fight_url: string;
  result: string | null;
  weight_class: string | null;
  is_title_fight: boolean | null;
  method: string | null;
  finish_round: number | null;
  finish_time: string | null;
  scheduled_rounds: number | null;
  bonus_fotn: boolean;
  bonus_potn: boolean;
  sig_strikes_landed: number;
  control_time_seconds: number | null;
  knockdowns: number;
  sig_strikes_head_attempted: number;
  sig_strikes_body_attempted: number;
  sig_strikes_leg_attempted: number;
  sig_strikes_distance_attempted: number;
  sig_strikes_clinch_attempted: number;
  sig_strikes_ground_attempted: number;
  sig_strikes_head_landed: number;
  sig_strikes_distance_landed: number;
  sig_strikes_clinch_landed: number;
  sig_strikes_ground_landed: number;
  takedowns_landed: number;
  takedowns_attempted: number;
  submission_attempts: number;
};

type RoundRow = {
  fighter_fight_stats_id: number;
  round: number;
  sig_strikes_landed: number;
  control_time_seconds: number | null;
  knockdowns: number;
};

function toRoundSide(rows: RoundRow[]): RoundStatsSide[] {
  return rows
    .slice()
    .sort((a, b) => a.round - b.round)
    .map((r) => ({ round: r.round, sigStrikesLanded: r.sig_strikes_landed, controlTimeSeconds: r.control_time_seconds, knockdowns: r.knockdowns }));
}

function toFightStatsSide(row: StatsRow, rounds: RoundRow[]): FightStatsSide {
  return {
    method: row.method ?? '',
    finishRound: row.finish_round,
    sigStrikesLandedTotal: row.sig_strikes_landed,
    controlTimeSecondsTotal: row.control_time_seconds,
    rounds: toRoundSide(rounds),
    bonusFightOfTheNight: row.bonus_fotn,
    bonusPerformanceOfTheNight: row.bonus_potn,
  };
}

// The streak badge fans read is a career streak, not the per-division one the
// v1 simulation produces: Islam Makhachev showed "2 V" (his welterweight wins
// only) after a lightweight run of 15. Recount it from the fighter's full pro
// record (fighter_fight_history, Sherdog, every promotion -- the same list the
// fighter page shows): no contests are skipped, a draw ends the streak.
// Fighters with no history keep the simulation's value.
async function applyCareerStreaks() {
  await sql`
    WITH h AS (
      SELECT fighter_id, result,
        ROW_NUMBER() OVER (PARTITION BY fighter_id ORDER BY event_date DESC, id DESC) AS rn
      FROM fighter_fight_history
      WHERE result IN ('win', 'loss', 'draw')
        AND fighter_id IN (SELECT fighter_id FROM fighter_ratings)
    ),
    latest AS (SELECT fighter_id, result FROM h WHERE rn = 1),
    streaks AS (
      SELECT l.fighter_id,
        CASE l.result WHEN 'win' THEN 1 WHEN 'loss' THEN -1 ELSE 0 END
          * (COALESCE(MIN(h.rn) FILTER (WHERE h.result <> l.result), MAX(h.rn) + 1) - 1) AS streak
      FROM latest l JOIN h ON h.fighter_id = l.fighter_id
      GROUP BY l.fighter_id, l.result
    )
    UPDATE fighter_ratings fr SET current_streak = streaks.streak
    FROM streaks WHERE fr.fighter_id = streaks.fighter_id
  `;
}

async function main() {
  const todayIso = new Date().toISOString().slice(0, 10);
  // Fail loudly before touching the DB if the trained model is missing/stale.
  const winPredictor = loadWinPredictor(WIN_PREDICTOR_PATH);
  console.log('Ensuring schema...');
  await ensureSchema();
  // `--snapshot-only`: just (re)write this week's snapshot from the current
  // fighter_ratings, without recomputing -- e.g. to seed the first week.
  if (process.argv.includes('--snapshot-only')) {
    await writeWeeklySnapshot(weekStartIso(todayIso));
    console.log(`Weekly snapshot written for the week of ${weekStartIso(todayIso)} (no recompute).`);
    return;
  }
  // `--streaks-only`: just recount the career streaks (applyCareerStreaks).
  if (process.argv.includes('--streaks-only')) {
    await applyCareerStreaks();
    console.log('Career streaks updated (no recompute).');
    return;
  }

  // `--dry-run=<file.json>`: compute everything, write nothing to Neon -- the
  // fighter_ratings rows go to that file instead (to compare two runs).
  const dryRunFile = process.argv.find((a) => a.startsWith('--dry-run='))?.slice('--dry-run='.length) ?? null;
  const dryRunRows: Record<string, unknown>[] = [];

  // fighter_rating_history is a full recomputation every run (not an
  // incremental append) -- fighter_ratings itself upserts by (fighter_id,
  // weight_class) so it self-corrects, but history rows have no natural
  // per-row uniqueness to upsert against, so it's cleared and rebuilt from
  // source data each time, same DELETE-then-insert pattern
  // sync-ufc-rankings.ts already uses for its own fully-recomputed table.
  if (!dryRunFile) await sql`DELETE FROM fighter_rating_history`;

  console.log('Loading fighter_fight_stats + fighter_fight_round_stats + fighters + rankings from Neon...');
  const allStatsRows = (await sql`
    SELECT ffs.id, ffs.fighter_id, f.name AS fighter_name, ffs.opponent_name, ffs.event_date,
           ffs.ufcstats_fight_url, ffs.result, ffs.weight_class, ffs.is_title_fight, ffs.method,
           ffs.finish_round, ffs.finish_time, ffs.scheduled_rounds, ffs.bonus_fotn, ffs.bonus_potn, ffs.knockdowns,
           ffs.sig_strikes_landed, ffs.control_time_seconds,
           ffs.sig_strikes_head_attempted, ffs.sig_strikes_body_attempted, ffs.sig_strikes_leg_attempted,
           ffs.sig_strikes_distance_attempted, ffs.sig_strikes_clinch_attempted, ffs.sig_strikes_ground_attempted,
           ffs.sig_strikes_head_landed, ffs.sig_strikes_distance_landed, ffs.sig_strikes_clinch_landed, ffs.sig_strikes_ground_landed,
           ffs.takedowns_landed, ffs.takedowns_attempted, ffs.submission_attempts
    FROM fighter_fight_stats ffs
    JOIN fighters f ON f.id = ffs.fighter_id
  `) as StatsRow[];

  // UFC fights from `resultsOnlySince` on come from the `fights` table instead:
  // results only, no stats (data/lib/rating/results-only-fights.ts). By default
  // the day after the last UFCStats fight -- that scraper was removed on
  // 2026-10-28, so nothing newer has stats. `--results-only-since=YYYY-MM-DD`
  // moves the cutoff earlier, to exercise the results-only path on fights that
  // do have stats.
  const lastStatsDate = allStatsRows.reduce((max, r) => (r.event_date && r.event_date > max ? r.event_date : max), '');
  const resultsOnlySince =
    process.argv.find((a) => a.startsWith('--results-only-since='))?.slice('--results-only-since='.length) ??
    new Date(Date.parse(`${lastStatsDate}T00:00:00Z`) + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const statsRows = allStatsRows.filter((r) => !r.event_date || r.event_date < resultsOnlySince);
  // Each fighter is mapped to their UFC row (same sherdog_url): a UFC card can
  // point at the same person's Bellator row (Waldo Cortes-Acosta, Michael Page),
  // and their stats history sits on the UFC one. Road to UFC and the Contender
  // Series aren't UFC fights for FightScore (UFCStats never covered them).
  // A card the live sync never closed (all of UFC Fight Night 285, 2026-08-22,
  // is still "not finished" in `fights`) takes its results from fighter1's
  // Sherdog history (fighter_fight_history) instead.
  const resultOnlyRows = (await sql`
    WITH canon AS (
      SELECT x.id, COALESCE(
        (SELECT u.id FROM fighters u WHERE u.organization_id = 1 AND u.sherdog_url = x.sherdog_url ORDER BY u.id LIMIT 1),
        x.id) AS ufc_id, x.is_women
      FROM fighters x
    )
    SELECT f.id AS fight_id, e.date AS event_date, f.weight_class,
           CASE WHEN f.fight_finished THEN f.method ELSE h.method END AS method,
           CASE WHEN f.fight_finished THEN f.round ELSE h.round END AS round,
           CASE
             WHEN f.fight_finished THEN
               CASE WHEN f.winner_id IS NULL THEN NULL WHEN f.winner_id = f.fighter1_id THEN a.ufc_id ELSE b.ufc_id END
             WHEN h.result = 'win' THEN a.ufc_id
             WHEN h.result = 'loss' THEN b.ufc_id
           END AS winner_id,
           a.ufc_id AS fighter1_id, b.ufc_id AS fighter2_id, f.is_title_fight, f.is_main_event,
           COALESCE(a.is_women, false) OR COALESCE(b.is_women, false) AS is_women
    FROM fights f
    JOIN events e ON e.id = f.event_id
    JOIN canon a ON a.id = f.fighter1_id
    JOIN canon b ON b.id = f.fighter2_id
    LEFT JOIN LATERAL (
      SELECT hh.result, hh.method, hh.round FROM fighter_fight_history hh
      WHERE hh.fighter_id = f.fighter1_id AND hh.event_date = e.date ORDER BY hh.id LIMIT 1
    ) h ON NOT f.fight_finished
    WHERE e.organization_id = 1 AND (f.fight_finished OR h.result IS NOT NULL)
      AND e.name !~* '(road to ufc|contender series)'
      AND e.date >= ${resultsOnlySince} AND e.date <= ${todayIso}
    ORDER BY e.date, f.id
  `) as ResultOnlyFightRow[];
  const resultsOnly = resultsOnlyCareerInputs(resultOnlyRows);
  console.log(
    `Results only (no stats) from ${resultsOnlySince}: ${resultsOnly.fights.length} fight(s), ${resultsOnly.noResults.length} draw/NC, ` +
      `${resultsOnly.skippedUnmatchedDivision} skipped (unmatched weight class), ${resultsOnly.skippedNoResult} skipped (no winner, not a draw/NC).`,
  );

  const roundRows = (await sql`
    SELECT fighter_fight_stats_id, round, sig_strikes_landed, control_time_seconds, knockdowns
    FROM fighter_fight_round_stats
  `) as RoundRow[];
  const roundsByStatsId = new Map<number, RoundRow[]>();
  for (const r of roundRows) {
    const list = roundsByStatsId.get(r.fighter_fight_stats_id) ?? [];
    list.push(r);
    roundsByStatsId.set(r.fighter_fight_stats_id, list);
  }

  const championIdByDivision = new Map<string, number>();
  const officialDivisionByFighter = new Map<number, string>();
  const rankingRows = (await sql`
    SELECT weight_class, rank, fighter_id FROM rankings
    WHERE organization_id = 1 AND fighter_id IS NOT NULL AND weight_class NOT ILIKE '%pound-for-pound%'
  `) as { weight_class: string; rank: number; fighter_id: number }[];
  for (const r of rankingRows) {
    if (r.rank === 0) championIdByDivision.set(r.weight_class, r.fighter_id);
    officialDivisionByFighter.set(r.fighter_id, r.weight_class);
  }

  const byFightUrl = new Map<string, StatsRow[]>();
  for (const row of statsRows) {
    const list = byFightUrl.get(row.ufcstats_fight_url) ?? [];
    list.push(row);
    byFightUrl.set(row.ufcstats_fight_url, list);
  }

  type Pair = { winner: StatsRow; loser: StatsRow };
  const pairs: Pair[] = [];
  // No contests / draws: no points move, but they count as activity for the
  // inactivity erosion (see DivisionNoResultInput).
  const noResultsByDivision = new Map<string, DivisionNoResultInput[]>();
  Array.from(byFightUrl.values()).forEach((rows) => {
    if (rows.length !== 2) return;
    if (rows.every((r) => r.result === 'nc' || r.result === 'draw') && rows[0].event_date) {
      const division = normalizeWeightClass(rows[0].weight_class ?? '');
      if (!division) return;
      const list = noResultsByDivision.get(division) ?? [];
      list.push({ eventDate: rows[0].event_date, fighterIds: [rows[0].fighter_id, rows[1].fighter_id], isDraw: rows[0].result === 'draw' });
      noResultsByDivision.set(division, list);
      return;
    }
    const winner = rows.find((r) => r.result === 'win');
    const loser = rows.find((r) => r.result === 'loss');
    if (!winner || !loser) return;
    pairs.push({ winner, loser });
  });

  const byDivision = new Map<string, Pair[]>();
  let skippedUnmatchedDivision = 0;
  for (const pair of pairs) {
    const division = normalizeWeightClass(pair.winner.weight_class ?? '');
    if (!division) {
      skippedUnmatchedDivision++;
      continue;
    }
    const list = byDivision.get(division) ?? [];
    list.push(pair);
    byDivision.set(division, list);
  }
  console.log(`Grouped ${pairs.length} fights into ${byDivision.size} divisions (${skippedUnmatchedDivision} skipped -- unmatched weight class).`);

  const toFightInput = (p: Pair): DivisionFightInput => ({
    fightUrl: p.winner.ufcstats_fight_url,
    eventDate: p.winner.event_date!,
    isTitleFight: p.winner.is_title_fight ?? false,
    isFiveRounds: p.winner.scheduled_rounds === 5,
    winnerId: p.winner.fighter_id,
    loserId: p.loser.fighter_id,
    winnerSide: toFightStatsSide(p.winner, roundsByStatsId.get(p.winner.id) ?? []),
    loserSide: toFightStatsSide(p.loser, roundsByStatsId.get(p.loser.id) ?? []),
  });
  const byDate = <T extends { eventDate: string }>(a: T, b: T) => (a.eventDate < b.eventDate ? -1 : a.eventDate > b.eventDate ? 1 : 0);

  // FightScore v2: one chronological pass over every division.
  const careerFights: CareerFightInput[] = Array.from(byDivision.entries())
    .flatMap(([division, divisionPairs]) => divisionPairs.filter((p) => p.winner.event_date).map((p) => ({ ...toFightInput(p), division })))
    .concat(resultsOnly.fights)
    .sort(byDate);
  const careerNoResults: CareerNoResultInput[] = Array.from(noResultsByDivision.entries())
    .flatMap(([division, list]) => list.map((n) => ({ ...n, division })))
    .concat(resultsOnly.noResults)
    .sort(byDate);
  // Debutants start from their pre-UFC record (data/lib/rating/prospect-rating.ts).
  const career = simulateCareerRatings(careerFights, careerNoResults, DEFAULT_GLICKO_PARAMS, await loadProspectPrior());
  const ratingToday = new Map(Array.from(career.fighterStates.entries()).map(([id, state]) => [id, ratingAsOf(state, todayIso)]));
  const conservativeToday = (id: number) => conservativeRating(ratingToday.get(id)!.rating, ratingToday.get(id)!.rd, DEFAULT_GLICKO_PARAMS);

  // Eligibility + display scores for every (fighter, division) row up front:
  // the P4P scale needs every division's eligible fighters at once.
  const fighterIdSetsByDivision = new Map<string, Set<number>>();
  const idsIn = (division: string) => fighterIdSetsByDivision.get(division) ?? fighterIdSetsByDivision.set(division, new Set()).get(division)!;
  for (const [division, divisionPairs] of Array.from(byDivision.entries())) {
    for (const p of divisionPairs) if (p.winner.event_date) idsIn(division).add(p.winner.fighter_id).add(p.loser.fighter_id);
  }
  // Results-only fights (no stats) count for the division too, and how many of them each fighter has there.
  const resultsOnlyCount = new Map<string, number>(); // `${division}|${fighterId}`
  for (const fight of resultsOnly.fights) {
    for (const id of [fight.winnerId, fight.loserId]) {
      idsIn(fight.division).add(id);
      const key = `${fight.division}|${id}`;
      resultsOnlyCount.set(key, (resultsOnlyCount.get(key) ?? 0) + 1);
    }
  }
  const fighterIdsByDivision = new Map(Array.from(fighterIdSetsByDivision, ([division, ids]) => [division, Array.from(ids)]));
  const eligibleIdsByDivision = new Map<string, Set<number>>();
  const displayScoreByDivision = new Map<string, Map<number, number>>();
  for (const [division, ids] of Array.from(fighterIdsByDivision.entries())) {
    const rows = ids.map((fighterId) => {
      const state = career.fighterStates.get(fighterId)!;
      const isChampion = championIdByDivision.get(division) === fighterId;
      const eligible = isEligibleInDivision(
        {
          lastFightDateInDivision: state.lastFightDateByDivision.get(division) ?? null,
          isChampion,
          isHomeDivision: homeDivision(state, officialDivisionByFighter.get(fighterId), todayIso) === division,
        },
        todayIso,
      );
      return { fighterId, conservative: conservativeToday(fighterId), isChampion, eligible };
    });
    eligibleIdsByDivision.set(division, new Set(rows.filter((r) => r.eligible).map((r) => r.fighterId)));
    displayScoreByDivision.set(division, divisionDisplayScores(rows));
  }
  // Pound-for-pound: one common scale per gender; champions kept above their own division's challengers.
  const p4pScoreByFighter = new Map<number, number>();
  for (const women of [false, true]) {
    const eligible = new Set<number>();
    const all = new Set<number>();
    for (const [division, ids] of Array.from(fighterIdsByDivision.entries())) {
      if (division.startsWith("Women's") !== women) continue;
      ids.forEach((id) => all.add(id));
      eligibleIdsByDivision.get(division)!.forEach((id) => eligible.add(id));
    }
    const scores = poundForPoundScores(Array.from(all, (fighterId) => ({ fighterId, conservative: conservativeToday(fighterId), eligible: eligible.has(fighterId) })));
    const divisions = Array.from(fighterIdsByDivision.keys())
      .filter((division) => division.startsWith("Women's") === women)
      .map((division) => ({ championId: championIdByDivision.get(division), eligibleIds: eligibleIdsByDivision.get(division)! }));
    capChallengersBelowChampion(scores, divisions).forEach((score, id) => p4pScoreByFighter.set(id, score));
  }

  // Style: from the fighter's whole UFC career (every division, no contests
  // included -- style is how they fight, not whether they won), recent fights
  // weighted more. Labelled per division below, against that division's pool.
  const styleRowsByFighter = new Map<number, StatsRow[]>();
  for (const row of statsRows) {
    if (!row.event_date) continue;
    const list = styleRowsByFighter.get(row.fighter_id) ?? [];
    list.push(row);
    styleRowsByFighter.set(row.fighter_id, list);
  }
  const styleTotalsByFighter = new Map<number, { totals: StyleSample; fights: number }>();
  for (const [fighterId, rows] of Array.from(styleRowsByFighter.entries())) {
    const samples: StyleSample[] = rows
      .sort((a, b) => (a.event_date! < b.event_date! ? -1 : a.event_date! > b.event_date! ? 1 : 0))
      .map((row) => ({
        seconds: minutesFought(row.finish_round, row.finish_time) * 60,
        fights: 1,
        koWins: row.result === 'win' && ufcStatsMethod(row.method) === 'ko' ? 1 : 0,
        subWins: row.result === 'win' && ufcStatsMethod(row.method) === 'sub' ? 1 : 0,
        takedownsLanded: row.takedowns_landed,
        controlSeconds: row.control_time_seconds ?? 0,
        groundLanded: row.sig_strikes_ground_landed,
        submissionAttempts: row.submission_attempts,
        distanceLanded: row.sig_strikes_distance_landed,
        headLanded: row.sig_strikes_head_landed,
        clinchLanded: row.sig_strikes_clinch_landed,
        knockdowns: row.knockdowns,
        sigLanded: row.sig_strikes_landed,
      }));
    styleTotalsByFighter.set(fighterId, { totals: decayedTotals(samples), fights: samples.length });
  }
  // Styles are measured against the division's recently active fighters, not
  // its 2000s fighters (striking volume has nearly doubled since 2005).
  const styleReferenceSince = `${Number(todayIso.slice(0, 4)) - 5}${todayIso.slice(4)}`;

  let totalFightersRated = 0;
  let totalHistoryRows = 0;
  let totalEstimatedFallbacks = 0;

  for (const division of Array.from(fighterIdsByDivision.keys()).sort()) {
    const divisionPairs = byDivision.get(division) ?? [];
    const sorted = divisionPairs
      .filter((p) => p.winner.event_date)
      .sort((a, b) => (a.winner.event_date! < b.winner.event_date! ? -1 : 1));

    const fights: DivisionFightInput[] = sorted.map(toFightInput);

    const noResults = (noResultsByDivision.get(division) ?? []).sort((a, b) => (a.eventDate < b.eventDate ? -1 : 1));
    // v1 point flow: win-predictor input (it was trained on these points) and per-division streak/former-champion/fight counts.
    const { fighterStates, history } = simulateDivisionRatings(fights, undefined, noResults);
    const eligibleIds = eligibleIdsByDivision.get(division)!;
    const displayScores = displayScoreByDivision.get(division)!;

    // Every fighter rated in this division: the v1 simulation only knows the
    // fights with stats, so a fighter whose fights here are all results-only
    // (no stats) has no v1 state -- defaults below.
    const fighterIds = Array.from(new Set([...Array.from(fighterStates.keys()), ...fighterIdsByDivision.get(division)!]));
    const lastFightDateOf = (fighterId: number) => {
      const v1 = fighterStates.get(fighterId)?.lastFightDate ?? null;
      const glicko = career.fighterStates.get(fighterId)?.lastFightDateByDivision.get(division) ?? null;
      return v1 && glicko ? (v1 > glicko ? v1 : glicko) : v1 ?? glicko;
    };
    const archetypeByFighter = classifyStyles(
      fighterIds.map((fighterId) => ({
        fighterId,
        ...(styleTotalsByFighter.get(fighterId) ?? { totals: decayedTotals([]), fights: 0 }),
        isReference: (lastFightDateOf(fighterId) ?? '') >= styleReferenceSince,
      })),
    );

    // Win predictor: each fighter's CURRENT state (last-5-fights style, recent
    // performance, activity as of today) vs a synthetic division-average
    // opponent, averaged over the same active pool as the score ceiling.
    const replayFights: ReplayFight[] = sorted.map((p, i) => ({
      eventDate: p.winner.event_date!,
      isTitleFight: p.winner.is_title_fight ?? false,
      winnerId: p.winner.fighter_id,
      loserId: p.loser.fighter_id,
      winnerSample: styleSampleFromRow(p.winner),
      loserSample: styleSampleFromRow(p.loser),
      dominanceScore: history[i].dominanceScore,
      winnerPointsAfter: history[i].winnerPointsAfter,
      loserPointsAfter: history[i].loserPointsAfter,
    }));
    const runningStates = replayDivision(replayFights);
    const profileByFighter = new Map<number, ReturnType<typeof toMatchupProfile>>();
    for (const [fighterId, running] of Array.from(runningStates.entries())) {
      // The simulation is authoritative for points/streak/champion/last-fight
      // (it also accounts for no contests/draws, which the replay doesn't see).
      const simulated = fighterStates.get(fighterId)!;
      running.points = simulated.points;
      running.currentStreak = simulated.currentStreak;
      running.isFormerChampion = simulated.isFormerChampion;
      running.lastFightDate = simulated.lastFightDate;
      profileByFighter.set(fighterId, toMatchupProfile(running, todayIso));
    }
    // Only fighters with a profile: one whose fights here are all results-only (no stats) has none.
    const eligibleWithProfile = Array.from(eligibleIds).filter((id) => profileByFighter.has(id));
    const averagePool = eligibleWithProfile.length > 0 ? eligibleWithProfile : Array.from(profileByFighter.keys());
    const divisionAverageProfile = averageMatchupProfiles(averagePool.map((id) => profileByFighter.get(id)!));
    const mlWinProbabilityByFighter = new Map<number, number>();
    for (const [fighterId, profile] of Array.from(profileByFighter.entries())) {
      mlWinProbabilityByFighter.set(fighterId, predictProbability(winPredictor, buildMatchupFeaturesFromProfiles(profile, divisionAverageProfile)));
    }

    // Upsert fighter_ratings.
    for (const fighterId of fighterIds) {
      const v1 = fighterStates.get(fighterId);
      const state = {
        currentStreak: v1?.currentStreak ?? 0, // career streak, from fighter_fight_history, overwrites it below
        isFormerChampion: v1?.isFormerChampion ?? false,
        fightsSimulated: (v1?.fightsSimulated ?? 0) + (resultsOnlyCount.get(`${division}|${fighterId}`) ?? 0),
        lastFightDate: lastFightDateOf(fighterId),
      };
      const { rating, rd } = ratingToday.get(fighterId)!;
      const displayScore = displayScores.get(fighterId)!;
      const isChampion = championIdByDivision.get(division) === fighterId;
      if (dryRunFile) {
        dryRunRows.push({
          fighter_id: fighterId, weight_class: division, points: rating, rating_deviation: rd, display_score: displayScore,
          p4p_score: p4pScoreByFighter.get(fighterId)!, fights_rated: state.fightsSimulated, last_fight_date: state.lastFightDate,
          is_champion: isChampion, is_ranking_eligible: eligibleIds.has(fighterId), style_archetype: archetypeByFighter.get(fighterId) ?? null,
        });
        totalFightersRated++;
        continue;
      }
      await sql`
        INSERT INTO fighter_ratings
          (fighter_id, weight_class, points, rating_deviation, display_score, p4p_score, current_streak, is_former_champion,
           style_archetype, fights_rated, last_fight_date, is_champion, is_ranking_eligible, ml_win_probability, updated_at)
        VALUES
          (${fighterId}, ${division}, ${rating}, ${rd}, ${displayScore}, ${p4pScoreByFighter.get(fighterId)!}, ${state.currentStreak}, ${state.isFormerChampion},
           ${archetypeByFighter.get(fighterId) ?? null}, ${state.fightsSimulated}, ${state.lastFightDate}, ${isChampion}, ${eligibleIds.has(fighterId)}, ${mlWinProbabilityByFighter.get(fighterId) ?? null}, now())
        ON CONFLICT (fighter_id, weight_class) DO UPDATE SET
          points = EXCLUDED.points,
          rating_deviation = EXCLUDED.rating_deviation,
          display_score = EXCLUDED.display_score,
          p4p_score = EXCLUDED.p4p_score,
          current_streak = EXCLUDED.current_streak,
          is_former_champion = EXCLUDED.is_former_champion,
          style_archetype = EXCLUDED.style_archetype,
          fights_rated = EXCLUDED.fights_rated,
          last_fight_date = EXCLUDED.last_fight_date,
          is_champion = EXCLUDED.is_champion,
          is_ranking_eligible = EXCLUDED.is_ranking_eligible,
          ml_win_probability = EXCLUDED.ml_win_probability,
          updated_at = now()
      `;
      totalFightersRated++;
    }

    // Insert fighter_rating_history: one row per fighter per fight (winner
    // and loser each get their own row for the same fight), with the Glicko
    // rating before/after -- so "quality wins" rank opponents by the rating
    // they actually had going in.
    const statsIdLookup = new Map<string, { winnerId: number; loserId: number }>();
    for (const p of sorted) statsIdLookup.set(p.winner.ufcstats_fight_url, { winnerId: p.winner.id, loserId: p.loser.id });

    for (const careerEntry of career.history) {
      if (careerEntry.division !== division) continue;
      const entry = {
        ...careerEntry,
        winnerPointsBefore: careerEntry.winnerBefore.rating,
        winnerPointsAfter: careerEntry.winnerAfter.rating,
        loserPointsBefore: careerEntry.loserBefore.rating,
        loserPointsAfter: careerEntry.loserAfter.rating,
      };
      const ids = statsIdLookup.get(entry.fightUrl);
      if (dryRunFile) {
        totalHistoryRows += 2;
        if (entry.dominanceEstimated) totalEstimatedFallbacks++;
        continue;
      }
      await sql`
        INSERT INTO fighter_rating_history
          (fighter_id, weight_class, fighter_fight_stats_id, points_before, points_after,
           opponent_points_before, dominance_score, dominance_estimated, computed_at)
        VALUES
          (${entry.winnerId}, ${division}, ${ids?.winnerId ?? null}, ${entry.winnerPointsBefore}, ${entry.winnerPointsAfter},
           ${entry.loserPointsBefore}, ${entry.dominanceScore}, ${entry.dominanceEstimated}, now())
      `;
      await sql`
        INSERT INTO fighter_rating_history
          (fighter_id, weight_class, fighter_fight_stats_id, points_before, points_after,
           opponent_points_before, dominance_score, dominance_estimated, computed_at)
        VALUES
          (${entry.loserId}, ${division}, ${ids?.loserId ?? null}, ${entry.loserPointsBefore}, ${entry.loserPointsAfter},
           ${entry.winnerPointsBefore}, ${entry.dominanceScore}, ${entry.dominanceEstimated}, now())
      `;
      totalHistoryRows += 2;
      if (entry.dominanceEstimated) totalEstimatedFallbacks++;
    }

    console.log(`  ${division}: ${fighterIds.length} fighters rated, ${history.length} fights processed, champion matched: ${championIdByDivision.has(division)}`);
  }

  console.log(
    `Done. ${totalFightersRated} fighter_ratings row(s) upserted, ${totalHistoryRows} fighter_rating_history row(s) inserted, ` +
      `${totalEstimatedFallbacks} used the dominance-estimated fallback, ${skippedUnmatchedDivision} fights skipped (unmatched weight class).`,
  );

  if (dryRunFile) {
    fs.writeFileSync(dryRunFile, JSON.stringify(dryRunRows, null, 1));
    console.log(`Dry run: nothing written to Neon; the fighter_ratings rows are in ${dryRunFile}.`);
    return;
  }

  await applyCareerStreaks();
  console.log('Career streaks updated.');

  const weekStart = weekStartIso(todayIso);
  await writeWeeklySnapshot(weekStart);
  console.log(`Weekly snapshot written for the week of ${weekStart}.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
