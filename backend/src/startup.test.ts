import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { FastifyBaseLogger } from "fastify";
import { warmCriticalCache } from "./startup.js";
import { createTestRedis } from "./test/fakeRedis.js";

describe("warmCriticalCache", () => {
  it("logs failures and returns without throwing", async () => {
    const redis = createTestRedis();
    redis.get = vi.fn(async () => {
      throw new Error("redis unavailable");
    }) as unknown as Redis["get"];

    const info = vi.fn();
    const error = vi.fn();
    const logger = { info, error } as unknown as FastifyBaseLogger;
    const pool = { query: vi.fn() } as unknown as Pool;

    await expect(
      warmCriticalCache({ pool, redis: redis as unknown as Redis, logger })
    ).resolves.toMatchObject({
      failedKeys: expect.arrayContaining([
        expect.stringContaining("markets"),
        expect.stringContaining("leaderboard"),
        expect.stringContaining("stats"),
      ]),
    });

    expect(error).toHaveBeenCalledTimes(3);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        failedKeys: expect.any(Array),
        durationMs: expect.any(Number),
      }),
      "Critical cache warming complete"
    );
  });
});
