import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";

import { buildServer } from "../server.js";
import { createFakePool } from "../test/fakePool.js";
import { resolveRateLimit } from "../cache/rateLimiter.js";
import { getRouteCacheControl } from "../cache/cacheControl.js";
import { classifyFastifyRoutes } from "./index.js";
import {
  LEGACY_API_DEPRECATED_AT,
  LEGACY_API_SUNSET,
  canonicalLegacyPath,
  deprecationHeaderValue,
  successorPath,
  sunsetHeaderValue,
} from "./versioning.js";

// One fake database for every read route: answers by recognising the query.
async function fakeQuery(text: string): Promise<{ rows: unknown[] }> {
  if (text.includes("GROUP BY category")) {
    return { rows: [{ name: "Crypto", open_markets: 2, total_markets: 3 }] };
  }
  if (text.includes("total_volume")) {
    return {
      rows: [{ total_markets: "3", total_volume: "42.0000000", total_users: "2", total_bets: "5" }],
    };
  }
  if (text.includes("FROM leaderboard")) {
    return { rows: [] };
  }
  return { rows: [] };
}

let server: FastifyInstance | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function start(): Promise<FastifyInstance> {
  server = buildServer({ pool: createFakePool(fakeQuery) });
  await server.ready();
  return server;
}

const PUBLIC_READ_PATHS = [
  "/stats",
  "/leaderboard",
  "/categories",
  "/markets",
  "/markets/resolution-status",
] as const;

describe("API versioning (#1175)", () => {
  describe.each(PUBLIC_READ_PATHS)("GET %s", (path) => {
    it("is served under /api/v1 without deprecation headers", async () => {
      const app = await start();
      const res = await app.inject({ method: "GET", url: `/api/v1${path}` });

      expect(res.statusCode).toBe(200);
      expect(res.headers.deprecation).toBeUndefined();
      expect(res.headers.sunset).toBeUndefined();
    });

    it("keeps the unversioned alias with an identical body and deprecation headers", async () => {
      const app = await start();
      const versioned = await app.inject({ method: "GET", url: `/api/v1${path}` });
      const legacy = await app.inject({ method: "GET", url: `/api${path}` });

      expect(legacy.statusCode).toBe(versioned.statusCode);
      if (path !== "/markets/resolution-status") {
        // resolution-status embeds a `checkedAt` timestamp, so compare shape only.
        expect(legacy.body).toBe(versioned.body);
      } else {
        expect(Object.keys(legacy.json())).toEqual(Object.keys(versioned.json()));
      }
      expect(legacy.headers.deprecation).toBe(deprecationHeaderValue());
      expect(legacy.headers.sunset).toBe(sunsetHeaderValue());
      expect(legacy.headers.link).toBe(`</api/v1${path}>; rel="successor-version"`);
    });
  });

  it("keeps the query string in the successor link", async () => {
    const app = await start();
    const res = await app.inject({ method: "GET", url: "/api/markets?filter=active&page=2" });

    expect(res.statusCode).toBe(200);
    expect(res.headers.link).toBe('</api/v1/markets?filter=active&page=2>; rel="successor-version"');
  });

  it("sends deprecation headers on alias error responses too", async () => {
    const app = await start();
    const res = await app.inject({ method: "GET", url: "/api/markets?page=-1" });

    expect(res.statusCode).toBe(400);
    expect(res.headers.deprecation).toBe(deprecationHeaderValue());
  });

  it("marks only the aliases as deprecated in the OpenAPI document", async () => {
    const app = await start();
    const spec = app.swagger() as { paths: Record<string, Record<string, { deprecated?: boolean }>> };

    for (const path of ["/stats", "/leaderboard", "/categories", "/markets", "/markets/{id}"]) {
      expect(spec.paths[`/api${path}`]?.get?.deprecated, `/api${path}`).toBe(true);
      expect(spec.paths[`/api/v1${path}`]?.get?.deprecated, `/api/v1${path}`).toBeUndefined();
    }
  });

  it("classifies every versioned route and alias in the auth registry", async () => {
    const app = await start();
    const result = classifyFastifyRoutes(app.registeredRoutes.filter((r) => r.method !== "HEAD"));

    const unclassified = result.unclassified.map((r) => r.canonicalKey);
    for (const path of PUBLIC_READ_PATHS) {
      expect(unclassified).not.toContain(`GET /api/v1${path}`);
      expect(unclassified).not.toContain(`GET /api${path}`);
    }
  });
});

describe("deprecation header values", () => {
  it("formats Deprecation as an RFC 9745 date and Sunset as an HTTP-date", () => {
    expect(deprecationHeaderValue()).toBe(`@${LEGACY_API_DEPRECATED_AT.getTime() / 1000}`);
    expect(sunsetHeaderValue()).toBe(LEGACY_API_SUNSET.toUTCString());
    expect(LEGACY_API_SUNSET.getTime()).toBeGreaterThan(LEGACY_API_DEPRECATED_AT.getTime());
  });

  it("maps legacy paths to their successor and back", () => {
    expect(successorPath("/api/markets/7?x=1")).toBe("/api/v1/markets/7?x=1");
    expect(successorPath("/api/v1/markets")).toBe("/api/v1/markets");
    expect(successorPath("/healthz")).toBe("/healthz");
    expect(canonicalLegacyPath("/api/v1/markets/7")).toBe("/api/markets/7");
    expect(canonicalLegacyPath("/api/markets/7")).toBe("/api/markets/7");
    expect(canonicalLegacyPath("/status")).toBe("/status");
  });
});

describe("shared per-route policies", () => {
  it("applies the same rate limit to a v1 route and its alias", () => {
    expect(resolveRateLimit("GET", "/api/v1/markets")).toEqual(resolveRateLimit("GET", "/api/markets"));
    expect(resolveRateLimit("GET", "/api/v1/markets/42")).toEqual(resolveRateLimit("GET", "/api/markets/42"));
    expect(resolveRateLimit("POST", "/api/v1/oracle/submit")).toEqual({ requests: 10, window: 60 });
  });

  it("applies the same Cache-Control policy to a v1 route and its alias", () => {
    for (const path of ["/markets", "/markets/42", "/markets/42/bets", "/stats", "/leaderboard", "/categories"]) {
      expect(getRouteCacheControl(`/api/v1${path}`)).toBe(getRouteCacheControl(`/api${path}`));
    }
    expect(getRouteCacheControl("/api/v1/profile/GABC/claimable")).toContain("no-store");
    expect(getRouteCacheControl("/api/v1/profile/GABC/referrals")).toContain("no-store");
  });

  it("counts both spellings against one rate-limit bucket", async () => {
    const app = await start();
    const first = await app.inject({ method: "GET", url: "/api/v1/stats" });
    const second = await app.inject({ method: "GET", url: "/api/stats" });

    const remainingFirst = Number(first.headers["x-ratelimit-remaining"]);
    const remainingSecond = Number(second.headers["x-ratelimit-remaining"]);
    expect(remainingSecond).toBe(remainingFirst - 1);
  });
});
