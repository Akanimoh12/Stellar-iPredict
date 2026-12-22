import { Pool } from "pg";
import { getAllBets } from "./bets.js";
import type { Bet } from "./bets.js";
import { getAllLeaderboardEntries, type LeaderboardEntry } from "./leaderboard.js";
import type { Queryable } from "./markets.js";
import * as poolModule from "./pool.js";

export type { Queryable };

export interface BetAggregates {
  totalBets: number;
  totalVolume: number;
  uniqueBettors: number;
  yesCount: number;
  noCount: number;
  yesVolume: number;
  noVolume: number;
  claimedCount: number;
  unclaimedCount: number;
}

export interface LeaderboardAggregates {
  totalPoints: number;
  totalWins: number;
  totalLosses: number;
  totalEntries: number;
}

export interface PlatformStats {
  bets: BetAggregates;
  leaderboard: LeaderboardAggregates;
}

function computeBetAggregates(bets: { marketId: number; bet: Bet }[]): BetAggregates {
  let totalVolume = 0;
  let yesCount = 0;
  let noCount = 0;
  let yesVolume = 0;
  let noVolume = 0;
  let claimedCount = 0;
  let unclaimedCount = 0;
  const bettors = new Set<string>();

  for (const { bet } of bets) {
    const amount = Number(bet.amount) || 0;
    totalVolume += amount;
    bettors.add(bet.address);

    if (bet.isYes) {
      yesCount++;
      yesVolume += amount;
    } else {
      noCount++;
      noVolume += amount;
    }

    if (bet.claimed) {
      claimedCount++;
    } else {
      unclaimedCount++;
    }
  }

  return {
    totalBets: bets.length,
    totalVolume,
    uniqueBettors: bettors.size,
    yesCount,
    noCount,
    yesVolume,
    noVolume,
    claimedCount,
    unclaimedCount,
  };
}

function computeLeaderboardAggregates(entries: LeaderboardEntry[]): LeaderboardAggregates {
  let totalPoints = 0;
  let totalWins = 0;
  let totalLosses = 0;

  for (const entry of entries) {
    totalPoints += entry.points;
    totalWins += entry.won;
    totalLosses += entry.lost;
  }

  return {
    totalPoints,
    totalWins,
    totalLosses,
    totalEntries: entries.length,
  };
}

export function getPlatformStats(): PlatformStats {
  const allBets = getAllBets();
  const allEntries = getAllLeaderboardEntries();
  return {
    bets: computeBetAggregates(allBets),
    leaderboard: computeLeaderboardAggregates(allEntries),
  };
}

/** Global statistics shape returned by the API and DB queries. */
export interface GlobalStats {
  totalMarkets: number;
  totalVolume: string;
  volume: bigint;
  totalUsers: number;
  totalBets: number;
}

export interface GlobalStatsRow {
  total_markets: string;
  total_volume: string;
  total_users: string;
  total_bets: string;
}

let pool: Pool | undefined;

/**
 * Default executor for global stats.
 *
 * The three aggregate scans are the heaviest read queries in the API and are
 * entirely point-in-time tolerant, so they use the read pool (replica when
 * configured, primary otherwise).
 */
function getDefaultDb(): Queryable {
  const readPool = (poolModule as { readPool?: Queryable }).readPool;
  if (readPool) {
    return readPool;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required");
  }
  pool ??= new Pool({ connectionString });
  return pool;
}

export function setStatsDbPool(p: Pool): void {
  pool = p;
}

export const GLOBAL_STATS_QUERY = `SELECT (SELECT COUNT(*)::text FROM markets) AS total_markets,
  (SELECT COALESCE(SUM(total_yes + total_no), 0)::text FROM markets) AS total_volume,
  (SELECT COUNT(DISTINCT address)::text FROM leaderboard) AS total_users,
  (SELECT COUNT(*)::text FROM bets) AS total_bets;`;

/**
 * Retrieves global platform statistics aggregated from markets, bets, and leaderboard tables.
 */
export async function getGlobalStats(db?: Queryable): Promise<GlobalStats> {
  const executor = db ?? getDefaultDb();
  const { rows } = await executor.query<GlobalStatsRow>(GLOBAL_STATS_QUERY);
  const row = rows[0];

  const totalMarkets = Number(row?.total_markets ?? 0);
  const totalVolume = row?.total_volume ?? "0";
  const totalUsers = Number(row?.total_users ?? 0);
  const totalBets = Number(row?.total_bets ?? 0);

  let volume = 0n;
  try {
    const intPart = totalVolume.split(".")[0];
    volume = BigInt(intPart || "0");
  } catch {
    volume = 0n;
  }

  return {
    totalMarkets,
    totalVolume,
    volume,
    totalUsers,
    totalBets,
  };
}

/** Bounds for the daily stats window. */
export const DAILY_STATS_DEFAULT_DAYS = 30;
export const DAILY_STATS_MIN_DAYS = 1;
export const DAILY_STATS_MAX_DAYS = 365;

/** Daily rollup row as returned by the database. */
export interface DailyStatsRow {
  day: string;
  volume: string;
  bets: string;
  unique_bettors: string;
  new_markets: string;
}

/** Daily rollup entry returned by the API. */
export interface DailyStats {
  day: string;
  volume: string;
  bets: number;
  uniqueBettors: number;
  newMarkets: number;
}

/**
 * Schema for the daily rollup table.
 *
 * The indexer refreshes `stats_daily_rollup` after each batch of indexed
 * events (upserting the affected day), so reads are a single indexed range
 * scan over `stats_daily_rollup_day_idx` and stay well under 50 ms.
 *
 * ```sql
 * CREATE TABLE IF NOT EXISTS stats_daily_rollup (
 *   day DATE PRIMARY KEY,
 *   volume NUMERIC(38, 0) NOT NULL DEFAULT 0,
 *   bets INTEGER NOT NULL DEFAULT 0,
 *   unique_bettors INTEGER NOT NULL DEFAULT 0,
 *   new_markets INTEGER NOT NULL DEFAULT 0
 * );
 * CREATE INDEX IF NOT EXISTS stats_daily_rollup_day_idx
 *   ON stats_daily_rollup (day);
 * ```
 */
export const DAILY_STATS_ROLLUP_DDL = `CREATE TABLE IF NOT EXISTS stats_daily_rollup (
  day DATE PRIMARY KEY,
  volume NUMERIC(38, 0) NOT NULL DEFAULT 0,
  bets INTEGER NOT NULL DEFAULT 0,
  unique_bettors INTEGER NOT NULL DEFAULT 0,
  new_markets INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS stats_daily_rollup_day_idx
  ON stats_daily_rollup (day);`;

/**
 * Single indexed range scan over the daily rollup table, ordered by day
 * ascending. `$1` is the number of days to look back from the current date.
 */
export const DAILY_STATS_QUERY = `SELECT day::text AS day,
  volume::text AS volume,
  bets::text AS bets,
  unique_bettors::text AS unique_bettors,
  new_markets::text AS new_markets
FROM stats_daily_rollup
WHERE day >= (CURRENT_DATE - ($1::int - 1))
ORDER BY day ASC;`;

/**
 * Normalises the requested day window into the bounded range
 * [DAILY_STATS_MIN_DAYS, DAILY_STATS_MAX_DAYS], falling back to the default
 * for missing or non-numeric input.
 */
export function clampDailyStatsDays(days?: number | string | null): number {
  const parsed = typeof days === "string" ? Number(days) : days;
  if (parsed === undefined || parsed === null || !Number.isFinite(parsed)) {
    return DAILY_STATS_DEFAULT_DAYS;
  }
  const truncated = Math.trunc(parsed);
  if (truncated < DAILY_STATS_MIN_DAYS) {
    return DAILY_STATS_MIN_DAYS;
  }
  if (truncated > DAILY_STATS_MAX_DAYS) {
    return DAILY_STATS_MAX_DAYS;
  }
  return truncated;
}

/**
 * Retrieves daily volume, bet count, unique bettors and new markets from the
 * daily rollup table for the last `days` days (bounded to 1..365).
 */
export async function getDailyStats(
  days?: number | string | null,
  db?: Queryable,
): Promise<DailyStats[]> {
  const boundedDays = clampDailyStatsDays(days);
  const executor = db ?? getDefaultDb();
  const { rows } = await executor.query<DailyStatsRow>(DAILY_STATS_QUERY, [boundedDays]);

  return rows.map((row) => ({
    day: row.day,
    volume: row.volume ?? "0",
    bets: Number(row.bets ?? 0),
    uniqueBettors: Number(row.unique_bettors ?? 0),
    newMarkets: Number(row.new_markets ?? 0),
  }));
}
