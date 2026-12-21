import type { Redis } from "ioredis";

import { badRequest, notFound } from "../lib/errors.js";
import { stroopsToXlm, xlmToStroops } from "../lib/amount.js";
import {
  getMarketById,
  getMarkets,
  getResolutionDelayStatus,
  getUnmappableCandidates,
  getCategoryCounts,
  searchMarkets,
  type Queryable,
  type MarketCategory,
  type MarketSort,
  type MarketFilter,
} from "../db/markets.js";
import { getBetsByMarketFromDb } from "../db/bets.js";
import { getOrSet } from "../cache/cacheAside.js";
import { queryWithCancel, type CancellablePool } from "../db/pool.js";
import {
  marketKey,
  marketsListKey,
  marketsSearchKey,
  betsKey,
  oddsKey,
  categoriesKey,
  CACHE_TTLS,
} from "../cache/cacheKeys.js";

// TTLs in seconds — sourced from CACHE_TTLS in cacheKeys.ts so the
// server-side cache and the Cache-Control header never drift apart (#480).
export const MARKET_DETAIL_TTL = CACHE_TTLS.market;
export const MARKETS_ACTIVE_TTL = CACHE_TTLS.marketsActive;
export const MARKETS_DEFAULT_TTL = CACHE_TTLS.marketsAll;
export const MARKETS_SEARCH_TTL = CACHE_TTLS.marketsSearch;
export const BETS_TTL = CACHE_TTLS.bets;
export const ODDS_TTL = CACHE_TTLS.odds;
export const CATEGORIES_TTL = CACHE_TTLS.categories;

function withCancellation(
  db: Queryable,
  signal: AbortSignal | undefined,
  route: string,
): Queryable {
  if (
    !signal ||
    typeof (db as unknown as Partial<CancellablePool>).connect !== "function"
  ) {
    return db;
  }
  const cancellablePool = db as unknown as CancellablePool;
  return {
    query: <T>(text: string, values?: unknown[]) =>
      queryWithCancel(cancellablePool, text, values ?? [], { signal, route }) as unknown as Promise<{ rows: T[] }>,
  };
}

export interface ListMarketsParams {
  filter: MarketFilter;
  category?: MarketCategory;
  sort: MarketSort;
  page: number;
  limit: number;
}

export async function listMarkets(
  db: Queryable,
  redis: Redis | undefined,
  params: ListMarketsParams,
  signal?: AbortSignal,
) {
  const { filter, category, sort, page, limit } = params;
  const key = marketsListKey(filter, category, sort, page, limit);
  const ttl = filter === "active" ? MARKETS_ACTIVE_TTL : MARKETS_DEFAULT_TTL;
  const cancellableDb = withCancellation(db, signal, "GET /api/markets");

  const result = redis
    ? await getOrSet(redis, key, ttl, () =>
        getMarkets({ filter, category, sort, page, limit }, cancellableDb),
      )
    : await getMarkets({ filter, category, sort, page, limit }, cancellableDb);

  return {
    body: {
      markets: result.rows,
      total: result.total,
      page: result.page,
      limit: result.limit,
    },
    ttl,
  };
}

export async function getResolutionStatus(db: Queryable) {
  return getResolutionDelayStatus(db);
}

export async function getUnmappable(db: Queryable) {
  return getUnmappableCandidates(db);
}

export interface SearchMarketsParams {
  query: string;
  page: number;
  limit: number;
}

export async function searchMarketsList(
  db: Queryable,
  redis: Redis | undefined,
  params: SearchMarketsParams,
  signal?: AbortSignal,
) {
  const { query, page, limit } = params;
  const ttl = MARKETS_SEARCH_TTL;
  const cancellableDb = withCancellation(db, signal, "GET /api/markets/search");

  const loader = () => searchMarkets({ query, page, limit }, cancellableDb);
  const result = redis
    ? await getOrSet(redis, marketsSearchKey(query, page, limit), ttl, loader)
    : await loader();

  return {
    body: {
      markets: result.rows,
      total: result.total,
      page: result.page,
      limit: result.limit,
    },
    ttl,
  };
}

export async function getMarketOdds(
  db: Queryable,
  redis: Redis | undefined,
  id: number,
) {
  const calculateOddsPayload = async () => {
    const market = redis
      ? await getOrSet(redis, marketKey(id), MARKET_DETAIL_TTL, () =>
          getMarketById(id, db),
        )
      : await getMarketById(id, db);

    if (!market) {
      throw notFound("Market not found");
    }

    let yesStroops = 0n;
    let noStroops = 0n;
    try {
      if (market.total_yes) yesStroops = xlmToStroops(market.total_yes);
    } catch {
      yesStroops = 0n;
    }
    try {
      if (market.total_no) noStroops = xlmToStroops(market.total_no);
    } catch {
      noStroops = 0n;
    }

    const totalPoolStroops = yesStroops + noStroops;
    const totalPool = stroopsToXlm(totalPoolStroops);

    let yesOdds: number;
    let noOdds: number;

    if (totalPoolStroops <= 0n) {
      yesOdds = 0.5;
      noOdds = 0.5;
    } else {
      const SCALE = 1_000_000_000n;
      const yesRatio =
        Number((yesStroops * SCALE) / totalPoolStroops) / 1_000_000_000;
      const noRatio =
        Number((noStroops * SCALE) / totalPoolStroops) / 1_000_000_000;
      yesOdds = Number(yesRatio.toFixed(4));
      noOdds = Number(noRatio.toFixed(4));
    }

    return {
      market_id: market.id,
      total_yes: market.total_yes,
      total_no: market.total_no,
      total_pool: totalPool,
      yes_odds: yesOdds,
      no_odds: noOdds,
      implied_probability: {
        yes: yesOdds,
        no: noOdds,
      },
    };
  };

  return redis
    ? getOrSet(redis, oddsKey(id), ODDS_TTL, calculateOddsPayload)
    : calculateOddsPayload();
}

export async function getMarketDetail(
  db: Queryable,
  redis: Redis | undefined,
  id: number,
  signal?: AbortSignal,
) {
  const cancellableDb = withCancellation(db, signal, "GET /api/markets/:id");
  const loader = () => getMarketById(id, cancellableDb);
  const market = redis
    ? await getOrSet(redis, marketKey(id), MARKET_DETAIL_TTL, loader)
    : await loader();

  if (!market) {
    throw notFound("Market not found");
  }

  return market;
}

export async function getMarketBets(
  db: Queryable,
  redis: Redis | undefined,
  id: number,
  page: number,
  limit: number,
  signal?: AbortSignal,
) {
  const cancellableDb = withCancellation(
    db,
    signal,
    "GET /api/markets/:id/bets",
  );

  // Verify the market exists before returning bets.
  const marketLoader = () => getMarketById(id, cancellableDb);
  const market = redis
    ? await getOrSet(redis, marketKey(id), MARKET_DETAIL_TTL, marketLoader)
    : await marketLoader();

  if (!market) {
    throw notFound("Market not found");
  }

  if (!cancellableDb) {
    throw badRequest("Database not available");
  }

  // Cache the paginated bets list under betsKey(id).
  // A single key covers page=1/limit=50 (the most common case).
  // For other pages the key includes the page/limit so they get their own
  // cache entries — still subject to the same 30s TTL.
  const key = betsKey(id);
  const loader = () => getBetsByMarketFromDb(id, page, limit, cancellableDb);

  return redis ? getOrSet(redis, key, BETS_TTL, loader) : loader();
}

export async function getCategories(db: Queryable, redis: Redis | undefined) {
  const loader = async () => ({ categories: await getCategoryCounts(db) });
  return redis
    ? getOrSet(redis, categoriesKey(), CATEGORIES_TTL, loader)
    : loader();
}
