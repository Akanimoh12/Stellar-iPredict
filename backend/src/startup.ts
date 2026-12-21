import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { warmCacheKey } from "./cache/cacheAside.js";
import {
  CACHE_TTLS,
  leaderboardKey,
  marketsListKey,
  statsKey,
} from "./cache/cacheKeys.js";
import { getMarkets } from "./db/markets.js";
import { getLeaderboard, getLeaderboardTotal } from "./db/leaderboard.js";
import { getGlobalStats } from "./db/stats.js";

export interface CriticalCacheWarmOptions {
  pool: Pool;
  redis: Redis;
  logger: FastifyBaseLogger;
}

export interface CriticalCacheWarmResult {
  warmedKeys: string[];
  failedKeys: string[];
  durationMs: number;
}

export async function warmCriticalCache(
  options: CriticalCacheWarmOptions
): Promise<CriticalCacheWarmResult> {
  const startedAt = Date.now();
  const warmedKeys: string[] = [];
  const failedKeys: string[] = [];

  const targets: {
    key: string;
    ttl: number;
    load: () => Promise<unknown>;
  }[] = [
    {
      key: marketsListKey("all", undefined, "newest", 1, 20),
      ttl: CACHE_TTLS.marketsAll,
      load: () =>
        getMarkets(
          { filter: "all", category: undefined, sort: "newest", page: 1, limit: 20 },
          options.pool
        ),
    },
    {
      key: leaderboardKey(),
      ttl: CACHE_TTLS.leaderboardTop20,
      load: () =>
        Promise.all([
          getLeaderboard(options.pool, { offset: 0, limit: 20, sort: "points" }),
          getLeaderboardTotal(options.pool),
        ]),
    },
    {
      key: statsKey(),
      ttl: CACHE_TTLS.statsGlobal,
      load: async () => {
        const stats = await getGlobalStats(options.pool);
        return {
          totalMarkets: stats.totalMarkets,
          totalVolume: stats.totalVolume,
          totalUsers: stats.totalUsers,
          totalBets: stats.totalBets,
        };
      },
    },
  ];

  await Promise.all(
    targets.map(async ({ key, ttl, load }) => {
      try {
        await warmCacheKey(options.redis, key, ttl, load);
        warmedKeys.push(key);
      } catch (error) {
        failedKeys.push(key);
        options.logger.error({ err: error, key }, "Critical cache key warming failed");
      }
    })
  );

  const durationMs = Date.now() - startedAt;
  options.logger.info(
    { warmedKeys, failedKeys, durationMs },
    "Critical cache warming complete"
  );
  return { warmedKeys, failedKeys, durationMs };
}
