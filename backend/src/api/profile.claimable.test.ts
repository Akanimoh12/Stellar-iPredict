import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import type { Redis } from "ioredis";
import type { FastifyInstance } from "fastify";

import { buildServer } from "../server.js";
import { createFakePool } from "../test/fakePool.js";
import { claimableKey } from "../cache/cacheKeys.js";
import { toClaimablePosition, winnerPayoutStroops } from "../db/bets.js";

/** Minimal in-memory stand-in for the ioredis calls cache-aside makes. */
function fakeRedis() {
  const store = new Map<string, string>();
  const redis = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    setex: vi.fn(async (key: string, _ttl: number, value: string) => {
      store.set(key, value);
      return "OK";
    }),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => keys.filter((key) => store.delete(key)).length),
    ping: vi.fn(async () => "PONG"),
    on: vi.fn(),
    status: "ready",
  };
  return { redis, store };
}

const ADDRESS = Keypair.random().publicKey();

const resolvedWinner = {
  market_id: "9",
  question: "Q?",
  net_amount: "10.0000000",
  gross_amount: "10.2000000",
  is_yes: true,
  outcome: true,
  cancelled: false,
  total_yes: "10.0000000",
  total_no: "30.0000000",
  resolved_at: new Date("2026-05-01T00:00:00.000Z"),
};

let server: FastifyInstance | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("claimable pricing (#1172)", () => {
  it("matches the contract's winner_payout integer division", () => {
    expect(winnerPayoutStroops(3n, 10n, 7n)).toBe(4n); // 30 / 7 = 4.28… → 4
    expect(winnerPayoutStroops(5n, 5n, 5n)).toBe(5n);
    expect(winnerPayoutStroops(5n, 9n, 0n)).toBe(0n);
  });

  it("classifies winners, losers and refunds", () => {
    expect(toClaimablePosition(resolvedWinner)).toMatchObject({ kind: "winnings", amount: "40.0000000" });
    expect(toClaimablePosition({ ...resolvedWinner, is_yes: false })).toMatchObject({
      kind: "rewards",
      amount: "0.0000000",
    });
    expect(toClaimablePosition({ ...resolvedWinner, cancelled: true, outcome: null })).toMatchObject({
      kind: "refund",
      amount: "10.2000000",
    });
  });
});

describe("GET /api/v1/profile/:address/claimable caching (#1172)", () => {
  function claimableRow() {
    return { ...resolvedWinner };
  }

  it("caches per address and serves the cached body until the key is evicted", async () => {
    const { redis, store } = fakeRedis();
    const query = vi.fn(async (text: string) =>
      text.includes("b.claimed = FALSE") ? { rows: [claimableRow()] } : { rows: [] },
    );
    server = buildServer({ pool: createFakePool(query), redis: redis as unknown as Redis, corsOrigins: [] });

    const first = await server.inject({ method: "GET", url: `/api/v1/profile/${ADDRESS}/claimable` });
    expect(first.statusCode).toBe(200);
    expect(first.json().total).toBe(1);
    expect(store.has(claimableKey(ADDRESS))).toBe(true);

    const claimableQueries = () => query.mock.calls.filter(([text]) => text.includes("b.claimed = FALSE")).length;
    expect(claimableQueries()).toBe(1);

    const second = await server.inject({ method: "GET", url: `/api/v1/profile/${ADDRESS}/claimable` });
    expect(second.json()).toEqual(first.json());
    expect(claimableQueries()).toBe(1); // served from cache

    // What the indexer does on a claim event for this address.
    store.delete(claimableKey(ADDRESS));
    query.mockImplementation(async () => ({ rows: [] }));

    const third = await server.inject({ method: "GET", url: `/api/v1/profile/${ADDRESS}/claimable` });
    expect(third.json()).toEqual({ claimable: [], total: 0 });
  });

  it("keys the cache by normalised address", () => {
    expect(claimableKey(ADDRESS)).toMatch(new RegExp(`^ipredict:v\\d+:claimable:${ADDRESS}$`));
  });

  it("never lets the HTTP response be cached", async () => {
    server = buildServer({ pool: createFakePool(async () => ({ rows: [] })), corsOrigins: [] });
    const res = await server.inject({ method: "GET", url: `/api/v1/profile/${ADDRESS}/claimable` });
    expect(res.headers["cache-control"]).toContain("no-store");
  });
});
