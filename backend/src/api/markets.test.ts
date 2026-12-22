import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createMarketsRoutes,
  parsePositiveInteger
} from "./markets";
import type { MarketRow, Queryable } from "../db/markets.js";
import { normaliseSearchQuery } from "../db/markets.js";
import { registerErrorHandler } from "../lib/errors.js";
import { registerCancellationHook } from "../lib/cancellation.js";
import { getAbandonedQueryCounts, resetAbandonedQueryCounts } from "../metrics.js";

function createMarket(overrides: Partial<MarketRow> = {}): MarketRow {
  return {
    id: 42,
    question: "Will XLM close above $1 by year end?",
    image_url: null,
    category: "Crypto",
    end_time: "1735689600",
    total_yes: "10.0000000",
    total_no: "5.0000000",
    resolved: false,
    outcome: null,
    cancelled: false,
    creator: "GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    bet_count: 3,
    created_at: new Date("2026-01-01T00:00:00.000Z"),
    updated_at: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides
  };
}

async function buildTestServer(db: Queryable) {
  const server = Fastify({ logger: false });
  registerErrorHandler(server);
  createMarketsRoutes(server, db);
  await server.ready();
  return server;
}

function createListDb(markets: MarketRow[]): Queryable {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("COUNT(*)::INT AS total ")) {
        // Fallback path used only when the windowed query's page is empty.
        return { rows: [{ total: markets.length }] };
      }
      // Main query: COUNT(*) OVER () rides along on every row.
      return {
        rows: markets.map((market) => ({ ...market, total_count: markets.length }))
      };
    }) as Queryable["query"]
  };
}

describe("normaliseSearchQuery (#1169)", () => {
  it("trims and collapses whitespace", () => {
    expect(normaliseSearchQuery("  stellar   prediction ")).toBe("stellar prediction");
  });

  it("rejects empty and whitespace-only queries", () => {
    expect(normaliseSearchQuery("")).toBeNull();
    expect(normaliseSearchQuery("   ")).toBeNull();
  });

  it("caps over-long queries at the documented limit", () => {
    expect(normaliseSearchQuery("a".repeat(150))).toHaveLength(100);
  });
});

describe("parsePositiveInteger", () => {
  it("accepts positive integers", () => {
    expect(parsePositiveInteger("1")).toBe(1);
    expect(parsePositiveInteger("42")).toBe(42);
  });

  it("rejects invalid ids", () => {
    expect(parsePositiveInteger("0")).toBeNull();
    expect(parsePositiveInteger("-1")).toBeNull();
    expect(parsePositiveInteger("1.5")).toBeNull();
    expect(parsePositiveInteger("abc")).toBeNull();
  });
});

describe("GET /api/markets/resolution-status (issue #645)", () => {
  const nowSec = Math.floor(Date.now() / 1000);

  it("reports on_time when nothing is overdue", async () => {
    const queryMock = vi.fn().mockResolvedValue({ rows: [] });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({ method: "GET", url: "/api/markets/resolution-status" });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.status).toBe("on_time");
    expect(body.overdueMarkets).toBe(0);
    expect(body.oldestOverdueSeconds).toBeNull();
    // static route must not be swallowed by /api/markets/:id
    expect(queryMock.mock.calls[0][0]).toContain("resolved = false");
  });

  it("reports delayed with the overdue market ids", async () => {
    const rows = [{ id: 7, end_time: String(nowSec - 3 * 60 * 60) }];
    const queryMock = vi.fn().mockResolvedValue({ rows });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const body = (await server.inject({ method: "GET", url: "/api/markets/resolution-status" })).json();
    expect(body.status).toBe("delayed");
    expect(body.overdueMarkets).toBe(1);
    expect(body.delayedMarketIds).toEqual([7]);
    expect(body.oldestOverdueSeconds).toBeGreaterThanOrEqual(3 * 60 * 60 - 5);
  });

  it("escalates to stalled when the oldest overdue market is very old", async () => {
    const rows = [{ id: 1, end_time: String(nowSec - 20 * 60 * 60) }];
    const server = await buildTestServer({
      query: vi.fn().mockResolvedValue({ rows }) as Queryable["query"],
    });
    const body = (await server.inject({ method: "GET", url: "/api/markets/resolution-status" })).json();
    expect(body.status).toBe("stalled");
  });
});

describe("GET /api/markets/:id", () => {
  it("returns the market", async () => {
    const market = createMarket();
    const queryMock = vi.fn().mockResolvedValue({ rows: [market] });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({
      method: "GET",
      url: "/api/markets/42"
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ...market,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z"
    });
    expect(queryMock.mock.calls[0][1]).toEqual([42]);
  });

  it("returns 404 for an unknown id", async () => {
    const queryMock = vi.fn().mockResolvedValue({ rows: [] });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({
      method: "GET",
      url: "/api/markets/999"
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      error: {
        code: "NOT_FOUND",
        message: "Market not found"
      }
    });
  });

  it("returns 400 when id is not a positive integer", async () => {
    const queryMock = vi.fn();
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({
      method: "GET",
      url: "/api/markets/0"
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        code: "BAD_REQUEST",
        message: "id must be a positive integer"
      }
    });
    expect(queryMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/markets — ETag / conditional GET", () => {
  it("sets an ETag header on the list response", async () => {
    const server = await buildTestServer(createListDb([createMarket()]));

    const response = await server.inject({ method: "GET", url: "/api/markets" });

    expect(response.statusCode).toBe(200);
    expect(response.headers.etag).toMatch(/^"[0-9a-f]{40}"$/);
  });

  it("returns 304 with no body when If-None-Match matches the current ETag", async () => {
    const server = await buildTestServer(createListDb([createMarket()]));

    const first = await server.inject({ method: "GET", url: "/api/markets" });
    const etag = first.headers.etag as string;

    const second = await server.inject({
      method: "GET",
      url: "/api/markets",
      headers: { "if-none-match": etag }
    });

    expect(second.statusCode).toBe(304);
    expect(second.body).toBe("");
    expect(second.headers.etag).toBe(etag);
  });

  it("returns 200 with the full body when If-None-Match is stale", async () => {
    const server = await buildTestServer(createListDb([createMarket()]));

    const response = await server.inject({
      method: "GET",
      url: "/api/markets",
      headers: { "if-none-match": '"stale-value"' }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().markets).toHaveLength(1);
  });

  it("changes the ETag when the underlying data changes", async () => {
    const serverA = await buildTestServer(createListDb([createMarket({ id: 1 })]));
    const serverB = await buildTestServer(
      createListDb([createMarket({ id: 1 }), createMarket({ id: 2 })])
    );

    const responseA = await serverA.inject({ method: "GET", url: "/api/markets" });
    const responseB = await serverB.inject({ method: "GET", url: "/api/markets" });

    expect(responseA.headers.etag).not.toBe(responseB.headers.etag);
  });
});

describe("GET /api/markets - category parameter", () => {
  it("accepts valid category in TitleCase", async () => {
    const market = createMarket({ category: "Crypto" });
    const db = createListDb([market]);
    const server = await buildTestServer(db);

    const response = await server.inject({
      method: "GET",
      url: "/api/markets?category=Crypto"
    });

    expect(response.statusCode).toBe(200);
    expect(db.query).toHaveBeenCalled();
  });

  it("normalizes category with leading/trailing whitespace", async () => {
    const market = createMarket({ category: "Crypto" });
    const db = createListDb([market]);
    const server = await buildTestServer(db);

    const response = await server.inject({
      method: "GET",
      url: "/api/markets?category=%20Crypto%20"
    });

    expect(response.statusCode).toBe(200);
    expect(db.query).toHaveBeenCalled();
  });

  it("normalizes category from lowercase to TitleCase", async () => {
    const market = createMarket({ category: "Crypto" });
    const db = createListDb([market]);
    const server = await buildTestServer(db);

    const response = await server.inject({
      method: "GET",
      url: "/api/markets?category=crypto"
    });

    expect(response.statusCode).toBe(200);
    expect(db.query).toHaveBeenCalled();
  });

  it("normalizes category from UPPERCASE to TitleCase", async () => {
    const market = createMarket({ category: "Sports" });
    const db = createListDb([market]);
    const server = await buildTestServer(db);

    const response = await server.inject({
      method: "GET",
      url: "/api/markets?category=SPORTS"
    });

    expect(response.statusCode).toBe(200);
    expect(db.query).toHaveBeenCalled();
  });

  it("normalizes category with mixed case to TitleCase", async () => {
    const market = createMarket({ category: "Politics" });
    const db = createListDb([market]);
    const server = await buildTestServer(db);

    const response = await server.inject({
      method: "GET",
      url: "/api/markets?category=pOlItIcS"
    });

    expect(response.statusCode).toBe(200);
    expect(db.query).toHaveBeenCalled();
  });

  it("normalizes category with both whitespace and mixed case", async () => {
    const market = createMarket({ category: "Entertainment" });
    const db = createListDb([market]);
    const server = await buildTestServer(db);

    const response = await server.inject({
      method: "GET",
      url: "/api/markets?category=%20eNtErTaInMeNt%20"
    });

    expect(response.statusCode).toBe(200);
    expect(db.query).toHaveBeenCalled();
  });

  it("rejects unknown category with 400 error", async () => {
    const queryMock = vi.fn();
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({
      method: "GET",
      url: "/api/markets?category=UnknownCategory"
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        code: "BAD_REQUEST",
        message: expect.stringContaining("Invalid category")
      }
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("rejects typoed query parameters and names the unknown parameter", async () => {
    const queryMock = vi.fn();
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({
      method: "GET",
      url: "/api/markets?catgory=sports",
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("catgory");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("rejects invalid category with 400 error", async () => {
    const queryMock = vi.fn();
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({
      method: "GET",
      url: "/api/markets?category=invalid"
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        code: "BAD_REQUEST",
        message: expect.stringContaining("Invalid category")
      }
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("accepts all valid categories", async () => {
    const validCategories = ["Crypto", "Sports", "Politics", "Entertainment", "Science"];
    const market = createMarket({ category: "Crypto" });
    const db = createListDb([market]);
    const server = await buildTestServer(db);

    for (const category of validCategories) {
      const response = await server.inject({
        method: "GET",
        url: `/api/markets?category=${category}`
      });
      expect(response.statusCode).toBe(200);
    }
  });

  it("works without category parameter (optional)", async () => {
    const market = createMarket();
    const db = createListDb([market]);
    const server = await buildTestServer(db);

    const response = await server.inject({
      method: "GET",
      url: "/api/markets"
    });

    expect(response.statusCode).toBe(200);
    expect(db.query).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Full-text search over questions (#1169)
// ---------------------------------------------------------------------------

describe("GET /api/markets/search (issue #1169)", () => {
  it("returns the matching market ranked first, in the list-endpoint shape", async () => {
    const market = createMarket({ id: 42, question: "Will XLM close above $1 by year end?" });
    const queryMock = vi.fn().mockResolvedValue({ rows: [{ ...market, total_count: 1 }] });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({ method: "GET", url: "/api/markets/search?q=xlm" });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.markets[0].id).toBe(42);
    expect(typeof body.total).toBe("number");
    expect(typeof body.page).toBe("number");
    expect(typeof body.limit).toBe("number");
    expect(queryMock.mock.calls[0][0]).toContain("search_vector");
    expect(queryMock.mock.calls[0][0]).toContain("plainto_tsquery");
    expect(queryMock.mock.calls[0][0]).toContain("ts_rank");
    // The sanitised query is passed as a parameter, never interpolated.
    expect(queryMock.mock.calls[0][1][0]).toBe("xlm");
  });

  it("normalises the query before it reaches the database", async () => {
    const market = createMarket();
    const queryMock = vi.fn().mockResolvedValue({ rows: [{ ...market, total_count: 1 }] });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({
      method: "GET",
      url: "/api/markets/search?q=%20%20stellar%20%20prediction%20%20",
    });

    expect(response.statusCode).toBe(200);
    expect(queryMock.mock.calls[0][1][0]).toBe("stellar prediction");
  });

  it("returns 400 with the standard error shape for an empty query", async () => {
    const queryMock = vi.fn();
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({ method: "GET", url: "/api/markets/search?q=" });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        code: "BAD_REQUEST",
        message: expect.stringContaining("q is required"),
      },
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("returns 400 for an over-long query", async () => {
    const queryMock = vi.fn();
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({
      method: "GET",
      url: `/api/markets/search?q=${"a".repeat(101)}`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("BAD_REQUEST");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("caches responses briefly with a public Cache-Control header", async () => {
    const market = createMarket();
    const queryMock = vi.fn().mockResolvedValue({ rows: [{ ...market, total_count: 1 }] });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({ method: "GET", url: "/api/markets/search?q=xlm" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=30, stale-while-revalidate=30");
  });
});

// ---------------------------------------------------------------------------
// Client-disconnect cancellation (#475)
// ---------------------------------------------------------------------------

/**
 * A `Queryable` that also looks like a real pg `Pool` (has `.connect()`),
 * which is what makes `withCancellation` in markets.ts treat it as
 * cancellable. The "connection" it hands out resolves `pg_backend_pid()`
 * immediately, then hangs on the real query until the test settles it —
 * mirroring the shape `queryWithCancel` (db/pool.ts) expects.
 */
function createCancellablePoolDouble(rows: unknown[]) {
  let resolveRealQuery!: (value: { rows: unknown[] }) => void;
  let rejectRealQuery!: (err: unknown) => void;

  const cancelCalls: unknown[][] = [];

  const client = {
    query: vi.fn(async (text: string) => {
      if (text === "SELECT pg_backend_pid() AS pid") {
        return { rows: [{ pid: 4321 }] };
      }
      return new Promise((resolve, reject) => {
        resolveRealQuery = resolve;
        rejectRealQuery = reject;
      });
    }),
    release: vi.fn(),
  };

  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async (text: string, params?: unknown[]) => {
      cancelCalls.push([text, params]);
      return { rows: [] };
    }),
  };

  return {
    pool: pool as unknown as Queryable,
    cancelCalls,
    settle: () => resolveRealQuery({ rows }),
    fail: (err: unknown) => rejectRealQuery(err),
  };
}

async function buildCancellableTestServer(db: Queryable) {
  const server = Fastify({ logger: false });
  registerCancellationHook(server);
  registerErrorHandler(server);
  createMarketsRoutes(server, db);
  await server.ready();
  return server;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("GET /api/markets/:id — cancellation on client disconnect (#475)", () => {
  beforeEach(() => {
    resetAbandonedQueryCounts();
  });

  it("completes normally when the client stays connected", async () => {
    const market = createMarket({ id: 7 });
    const fake = createCancellablePoolDouble([market]);
    const server = await buildCancellableTestServer(fake.pool);

    const responsePromise = server.inject({
      method: "GET",
      url: "/api/markets/7"
    });

    await flushMicrotasks();
    fake.settle();

    const response = await responsePromise;
    expect(response.statusCode).toBe(200);
    expect(fake.cancelCalls).toHaveLength(0);
    expect(getAbandonedQueryCounts()).toEqual([]);

    await server.close();
  });

  it("cancels the in-flight query via pg_cancel_backend when the client disconnects and records it", async () => {
    const fake = createCancellablePoolDouble([createMarket({ id: 9 })]);

    const server = Fastify({ logger: false });
    registerCancellationHook(server);

    let capturedRawResponse: { writableEnded: boolean; emit: (e: string) => void } | undefined;
    server.addHook("onRequest", async (_request, reply) => {
      capturedRawResponse = reply.raw as unknown as typeof capturedRawResponse;
    });

    registerErrorHandler(server);
    createMarketsRoutes(server, fake.pool);
    await server.ready();

    const responsePromise = server.inject({
      method: "GET",
      url: "/api/markets/9"
    });
    responsePromise.catch(() => {});

    // Let the handler start (pid lookup resolves), then simulate the client
    // going away before the query returns.
    await flushMicrotasks();
    await flushMicrotasks();
    capturedRawResponse?.emit("close");
    await flushMicrotasks();

    // Postgres reports the statement was cancelled.
    fake.fail(new Error("canceling statement due to user request"));

    const response = await responsePromise.catch(() => ({ statusCode: 499 }));

    // The handler's query rejected, so the route surfaces an error response
    // rather than hanging — nobody is left to want the (discarded) data.
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(fake.cancelCalls).toEqual([["SELECT pg_cancel_backend($1)", [4321]]]);
    expect(getAbandonedQueryCounts()).toEqual([
      { route: "GET /api/markets/:id", count: 1 }
    ]);

    await server.close();
  });
});

describe("GET /api/markets/unmappable (issue #745)", () => {
  const nowSec = Math.floor(Date.now() / 1000);

  function candidate(overrides: Partial<{ id: string; question: string; category: string; end_time: string }> = {}) {
    return {
      id: "1",
      question: "Will NOPE reach $1?",
      // Title case, as `markets.category` stores it.
      category: "Crypto",
      end_time: String(nowSec + 3600),
      ...overrides,
    };
  }

  it("returns open, un-cancelled markets ordered by soonest expiry", async () => {
    const queryMock = vi.fn().mockResolvedValue({
      rows: [candidate({ id: "expired-1", end_time: String(nowSec - 7200) }), candidate({ id: "soon" })],
    });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const response = await server.inject({ method: "GET", url: "/api/markets/unmappable" });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    // Static route must not be swallowed by /api/markets/:id.
    expect(queryMock.mock.calls[0][0]).toContain("resolved = false");
    expect(queryMock.mock.calls[0][0]).toContain("cancelled = false");
    expect(queryMock.mock.calls[0][0]).toContain("ORDER BY end_time ASC");
    expect(body.checked).toBe(2);
    expect(body.candidates[0].id).toBe("expired-1");
    expect(body.candidates[1].id).toBe("soon");
    expect(body.windowSeconds).toBeGreaterThan(0);
    expect(body.checkedAt).toBeTruthy();
  });

  it("returns the storage-form category the sweep needs, not a normalised one", async () => {
    // The oracle normalises "Crypto" → "crypto" itself. Doing it here would
    // hide a mismatch in the two definitions rather than surfacing it.
    const queryMock = vi.fn().mockResolvedValue({ rows: [candidate()] });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const body = (await server.inject({ method: "GET", url: "/api/markets/unmappable" })).json();

    expect(body.candidates[0].category).toBe("Crypto");
  });

  it("returns an empty list, not an error, when everything is resolvable", async () => {
    const server = await buildTestServer({
      query: vi.fn().mockResolvedValue({ rows: [] }) as Queryable["query"],
    });

    const response = await server.inject({ method: "GET", url: "/api/markets/unmappable" });

    expect(response.statusCode).toBe(200);
    expect(response.json().candidates).toEqual([]);
    expect(response.json().checked).toBe(0);
  });

  it("includes past-expiry markets by default, since those hold the most at risk", async () => {
    const queryMock = vi.fn().mockResolvedValue({ rows: [] });
    const server = await buildTestServer({ query: queryMock as Queryable["query"] });

    const body = (await server.inject({ method: "GET", url: "/api/markets/unmappable" })).json();

    expect(body.includePastExpiry).toBe(true);
    // $1 is the `includePastExpiry` boolean; the OR must admit past expiries.
    expect(queryMock.mock.calls[0][1]?.[0]).toBe(true);
  });

  it("is cached briefly — it drives a sweep, not a user-facing view", async () => {
    const server = await buildTestServer({
      query: vi.fn().mockResolvedValue({ rows: [] }) as Queryable["query"],
    });

    const response = await server.inject({ method: "GET", url: "/api/markets/unmappable" });

    expect(response.headers["cache-control"]).toBe("public, max-age=60");
  });
});
