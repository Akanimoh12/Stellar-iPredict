import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { getOrSet } from "../cache/cacheAside.js";
import { statsKey, CACHE_TTLS } from "../cache/cacheKeys.js";
import { cacheControlPublic } from "../cache/cacheControl.js";
import {
  getDailyStats,
  getGlobalStats,
  type DailyStatsRow,
  type Queryable,
} from "../db/stats.js";
import { computeEtag, matchesIfNoneMatch } from "../lib/etag.js";

const STATS_CACHE_TTL = CACHE_TTLS.statsGlobal;

export const DAILY_STATS_DEFAULT_DAYS = 30;
export const DAILY_STATS_MIN_DAYS = 1;
export const DAILY_STATS_MAX_DAYS = 365;

export interface StatsResponse {
  totalMarkets: number;
  totalVolume: string;
  totalUsers: number;
  totalBets: number;
}

export interface DailyStatsResponse {
  days: number;
  series: DailyStatsRow[];
}

export function clampDays(raw: unknown): number {
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;

  if (!Number.isFinite(parsed)) {
    return DAILY_STATS_DEFAULT_DAYS;
  }

  const truncated = Math.trunc(parsed);
  if (truncated < DAILY_STATS_MIN_DAYS) return DAILY_STATS_MIN_DAYS;
  if (truncated > DAILY_STATS_MAX_DAYS) return DAILY_STATS_MAX_DAYS;
  return truncated;
}

const statsResponseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    totalMarkets: { type: "number" },
    totalVolume: { type: "string" },
    totalUsers: { type: "number" },
    totalBets: { type: "number" },
  },
  required: ["totalMarkets", "totalVolume", "totalUsers", "totalBets"],
} as const;

const dailyStatsResponseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    days: { type: "number" },
    series: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          day: { type: "string" },
          volume: { type: "string" },
          bets: { type: "number" },
          uniqueBettors: { type: "number" },
          newMarkets: { type: "number" },
        },
        required: ["day", "volume", "bets", "uniqueBettors", "newMarkets"],
      },
    },
  },
  required: ["days", "series"],
} as const;

export function registerStatsRoutes(
  server: FastifyInstance,
  pool: Pool | Queryable,
  redis?: Redis,
  basePath = "/api",
): void {
  server.get(
    `${basePath}/stats`,
    {
      schema: {
        summary: "Platform-wide aggregate stats",
        tags: ["stats"],
        response: {
          200: statsResponseSchema,
          304: { type: "null", description: "Not modified — ETag matched" },
        },
      },
    },
    async (request, reply) => {
      const key = statsKey();

      const loader = async (): Promise<StatsResponse> => {
        const stats = await getGlobalStats(pool);
        return {
          totalMarkets: stats.totalMarkets,
          totalVolume: stats.totalVolume,
          totalUsers: stats.totalUsers,
          totalBets: stats.totalBets,
        };
      };

      const stats = redis
        ? await getOrSet(redis, key, STATS_CACHE_TTL, loader)
        : await loader();

      const etag = computeEtag(stats);
      reply.header("ETag", etag);
      reply.header("Cache-Control", cacheControlPublic(STATS_CACHE_TTL));

      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
        return reply.status(304).send();
      }

      return reply.status(200).send(stats);
    }
  );

  server.get(
    `${basePath}/stats/daily`,
    {
      schema: {
        summary: "Daily platform stats series",
        tags: ["stats"],
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            days: { type: "string" },
          },
        },
        response: {
          200: dailyStatsResponseSchema,
          304: { type: "null", description: "Not modified — ETag matched" },
        },
      },
    },
    async (request, reply) => {
      const query = (request.query ?? {}) as { days?: unknown };
      const days = clampDays(query.days);
      const key = statsKey(`daily:${days}`);

      const loader = async (): Promise<DailyStatsResponse> => {
        const series = await getDailyStats(pool, days);
        return { days, series };
      };

      const payload = redis
        ? await getOrSet(redis, key, STATS_CACHE_TTL, loader)
        : await loader();

      const etag = computeEtag(payload);
      reply.header("ETag", etag);
      reply.header("Cache-Control", cacheControlPublic(STATS_CACHE_TTL));

      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
        return reply.status(304).send();
      }

      return reply.status(200).send(payload);
    }
  );
}
