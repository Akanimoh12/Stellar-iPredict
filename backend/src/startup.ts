/**
 * The backend's one startup sequence — issue #632.
 *
 * Initialisation used to be spread across import-time side effects, so the
 * order in which modules were loaded decided what they saw. Now every step is
 * an explicit call, in the order below. Importing any module in `src/` does
 * nothing on its own; only {@link startBackend} starts the process.
 *
 * The order matters and is fixed:
 *
 * 1. **secrets** — resolve `*_FILE` / vault references into `process.env`.
 *    Must run before anything reads the environment.
 * 2. **config** — validate the environment. A `ConfigError` stops startup here,
 *    before any socket is opened.
 * 3. **database-driver** — set process-wide `pg` type parsers.
 * 4. **server** — build the Fastify app, connect, and start listening.
 *
 * Failures are thrown, not exited. The entrypoint (`index.ts`) reports them
 * and exits, so this module can be tested without killing the test runner.
 */

import { loadSecrets, summariseSecretsLoad } from "@ipredict/shared";
import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { loadConfig } from "./config/index.js";
import { configurePgTypeParsers } from "./db/pool.js";
import { startServer, type ServerConfig } from "./server.js";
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

/** The steps in the order they run. Exported so tests can assert the order. */
export const STARTUP_STEPS = ["secrets", "config", "database-driver", "server"] as const;
export type StartupStep = (typeof STARTUP_STEPS)[number];

/** Every side effect {@link startBackend} performs, injectable for tests. */
export interface StartupDependencies {
  loadSecrets: typeof loadSecrets;
  summariseSecrets: typeof summariseSecretsLoad;
  loadConfig: typeof loadConfig;
  configureDatabaseDriver: typeof configurePgTypeParsers;
  startServer: (config: ServerConfig) => Promise<unknown>;
  log: (line: string) => void;
}

const defaultDependencies: StartupDependencies = {
  loadSecrets,
  summariseSecrets: summariseSecretsLoad,
  loadConfig,
  configureDatabaseDriver: configurePgTypeParsers,
  startServer,
  log: (line) => console.info(line),
};

/**
 * Runs the startup sequence and resolves once the server is listening.
 *
 * @throws the first failing step's error; later steps do not run.
 */
export async function startBackend(
  server: ServerConfig,
  dependencies: StartupDependencies = defaultDependencies,
): Promise<void> {
  // 1. secrets
  const secrets = await dependencies.loadSecrets();
  dependencies.log(`[ipredict-backend] secrets: ${dependencies.summariseSecrets(secrets)}`);

  // 2. config — throws ConfigError on invalid input; nothing below runs.
  dependencies.loadConfig();

  // 3. database driver
  dependencies.configureDatabaseDriver();

  // 4. server
  await dependencies.startServer(server);
}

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
  options: CriticalCacheWarmOptions,
): Promise<CriticalCacheWarmResult> {
  const startedAt = Date.now();
  const warmedKeys: string[] = [];
  const failedKeys: string[] = [];
  const targets: { key: string; ttl: number; load: () => Promise<unknown> }[] = [
    {
      key: marketsListKey("all", undefined, "newest", 1, 20),
      ttl: CACHE_TTLS.marketsAll,
      load: () =>
        getMarkets(
          { filter: "all", category: undefined, sort: "newest", page: 1, limit: 20 },
          options.pool,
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

  await Promise.all(targets.map(async ({ key, ttl, load }) => {
    try {
      await warmCacheKey(options.redis, key, ttl, load);
      warmedKeys.push(key);
    } catch (error) {
      failedKeys.push(key);
      options.logger.error({ err: error, key }, "Critical cache key warming failed");
    }
  }));

  const durationMs = Date.now() - startedAt;
  options.logger.info({ warmedKeys, failedKeys, durationMs }, "Critical cache warming complete");
  return { warmedKeys, failedKeys, durationMs };
}
