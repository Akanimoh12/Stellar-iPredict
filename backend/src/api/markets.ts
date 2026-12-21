import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { z } from "zod";

import { badRequest, notFound } from "../lib/errors.js";
import { stroopsToXlm, xlmToStroops } from "../lib/amount.js";
import { computeEtag, matchesIfNoneMatch } from "../lib/etag.js";
import {
  getMarketById,
  getMarkets,
  getResolutionDelayStatus,
  getUnmappableCandidates,
  getCategoryCounts,
  searchMarkets,
  normaliseSearchQuery,
  MARKET_SEARCH_MAX_QUERY_LENGTH,
  type Queryable,
  type MarketCategory,
} from "../db/markets.js";
import { getBetsByMarketFromDb, getBetsByMarketKeyset } from "../db/bets.js";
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
import { cacheControlPublic } from "../cache/cacheControl.js";
import { MAX_PAGINATION_LIMIT, MAX_PAGINATION_OFFSET } from "../lib/pagination.js";

type MarketParams = {
  id: string;
};

// TTLs in seconds — sourced from CACHE_TTLS in cacheKeys.ts so the
// server-side cache and the Cache-Control header never drift apart (#480).
const MARKET_DETAIL_TTL = CACHE_TTLS.market;
const MARKETS_ACTIVE_TTL = CACHE_TTLS.marketsActive;
const MARKETS_DEFAULT_TTL = CACHE_TTLS.marketsAll;
const BETS_TTL = CACHE_TTLS.bets;
const ODDS_TTL = CACHE_TTLS.odds;
const CATEGORIES_TTL = CACHE_TTLS.categories;

export function parsePositiveInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return null;
  }

  return parsed;
}

const VALID_CATEGORIES = [
  "Crypto",
  "Sports",
  "Politics",
  "Entertainment",
  "Science",
] as const;

const categorySchema = z
  .string()
  .optional()
  .transform((val: string | undefined): MarketCategory | undefined => {
    if (!val) return undefined;
    // Trim whitespace
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    // Convert to TitleCase (first letter uppercase, rest lowercase)
    const normalized =
      trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
    return normalized as MarketCategory;
  })
  .refine((val: MarketCategory | undefined) => {
    if (!val) return true;
    return VALID_CATEGORIES.includes(val);
  }, {
    message: "Invalid category. Must be one of: Crypto, Sports, Politics, Entertainment, Science",
  });

const marketsQuerySchema = z
  .object({
    filter: z
      .enum(["active", "resolved", "ended", "cancelled", "all"])
      .default("all"),
    category: categorySchema,
    sort: z
      .enum(["newest", "volume", "ending_soon", "bettors"])
      .default("newest"),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_PAGINATION_LIMIT).default(20),
    cursor: z.string().min(1).optional(),
  })
  .superRefine(({ page, limit, cursor }, ctx) => {
    if (cursor) return;
    const offset = (page - 1) * limit;
    if (offset > MAX_PAGINATION_OFFSET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["page"],
        message: `Requested page produces offset ${offset}, above the maximum ${MAX_PAGINATION_OFFSET}. Use cursor-based pagination for deeper results.`,
      });
    }
  });

const searchQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_PAGINATION_LIMIT).default(20),
  })
  .superRefine(({ page, limit }, ctx) => {
    const offset = (page - 1) * limit;
    if (offset > MAX_PAGINATION_OFFSET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["page"],
        message: `Requested page produces offset ${offset}, above the maximum ${MAX_PAGINATION_OFFSET}. Use cursor-based pagination for deeper results.`,
      });
    }
  });

const marketResponseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "number" },
    question: { type: "string" },
    image_url: { type: ["string", "null"] },
    category: { type: "string" },
    end_time: { type: "string" },
    total_yes: { type: "string" },
    total_no: { type: "string" },
    resolved: { type: "boolean" },
    outcome: { type: ["boolean", "null"] },
    cancelled: { type: "boolean" },
    creator: { type: "string" },
    bet_count: { type: "number" },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
  },
  required: [
    "id",
    "question",
    "image_url",
    "category",
    "end_time",
    "total_yes",
    "total_no",
    "resolved",
    "outcome",
    "cancelled",
    "creator",
    "bet_count",
    "created_at",
    "updated_at",
  ],
} as const;

const oddsResponseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    market_id: { type: "number" },
    total_yes: { type: "string" },
    total_no: { type: "string" },
    total_pool: { type: "string" },
    yes_odds: { type: "number" },
    no_odds: { type: "number" },
    implied_probability: {
      type: "object",
      additionalProperties: false,
      properties: {
        yes: { type: "number" },
        no: { type: "number" },
      },
      required: ["yes", "no"],
    },
  },
  required: [
    "market_id",
    "total_yes",
    "total_no",
    "total_pool",
    "yes_odds",
    "no_odds",
    "implied_probability",
  ],
} as const;

const errorResponseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    error: {
      type: "object",
      additionalProperties: false,
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        requestId: { type: "string" },
      },
      required: ["code", "message", "requestId"],
    },
  },
  required: ["error"],
} as const;

/**
 * Wraps `db` so its queries are cancelled (see db/pool.ts `queryWithCancel`)
 * if `signal` aborts before they resolve — i.e. the client disconnected.
 *
 * Only ever used for these GET routes: each issues its own standalone,
 * read-only query outside of any transaction, so abandoning one mid-flight
 * can never leave a transaction half-committed. `db` is only a real
 * cancellable Postgres pool in production (it needs `.connect()` for the
 * pg_cancel_backend dance); unit tests inject a bare `{ query }` fake, which
 * this passes through untouched.
 */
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

export function createMarketsRoutes(
  app: FastifyInstance,
  db: Queryable,
  redis?: Redis,
  basePath = "/api",
): void {
  // ── GET /api/markets ──────────────────────────────────────────────────────
  app.get(
    `${basePath}/markets`,
    {
      preValidation: async (request, reply) => {
        const query = request.query as Record<string, unknown>;
        const unknownParameter = Object.keys(query).find(
          (key) =>
            key !== "filter" &&
            key !== "category" &&
            key !== "sort" &&
            key !== "page" &&
            key !== "limit",
        );
        if (unknownParameter) {
          return reply.status(400).send({
            error: {
              code: "BAD_REQUEST",
              message: `Unknown query parameter: ${unknownParameter}`,
              requestId: request.id,
            },
          });
        }
      },
      schema: {
        summary: "List markets with filtering, sorting and pagination",
        tags: ["markets"],
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            filter: {
              type: "string",
              enum: ["active", "resolved", "ended", "cancelled", "all"],
              description: "Filter markets by status",
            },
            category: {
              type: "string",
              description: "Filter by market category. Accepts: Crypto, Sports, Politics, Entertainment, Science. Case-insensitive and whitespace-trimming.",
            },
            sort: {
              type: "string",
              enum: ["newest", "volume", "ending_soon", "bettors"],
              description: "Sort order",
            },
            page: {
              type: "integer",
              minimum: 1,
              description: `Page number (1-indexed). (page - 1) × limit must not exceed ${MAX_PAGINATION_OFFSET}; use cursor-based pagination for deeper results.`,
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: MAX_PAGINATION_LIMIT,
              description: `Results per page (maximum ${MAX_PAGINATION_LIMIT})`,
            },
            cursor: {
              type: "string",
              description: "Opaque keyset cursor returned by a previous request.",
            },
          },
        },
                response: {
          200: {
            type: "object",
            additionalProperties: false,
            headers: {
              "Cache-Control": {
                type: "string",
                description:
                  "Cache directives. `max-age` mirrors the server-side Redis TTL. " +
                  "Varies by filter: `active` filter → 15s, default → 30s.",
                example: "public, max-age=30, stale-while-revalidate=30",
              },
              ETag: {
                type: "string",
                description: "Strong ETag for conditional GET (RFC 7232).",
              },
            },
            properties: {
              markets: { type: "array", items: marketResponseSchema },
              total: { type: "number" },
              page: { type: "number" },
              limit: { type: "number" },
              nextCursor: { type: "string" },
            },
            required: ["markets", "total", "page", "limit"],
          },
          304: { type: "null", description: "Not Modified" },
          400: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const parsed = marketsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: "BAD_REQUEST",
            message:
              parsed.error.issues[0]?.message ?? "Invalid query parameters",
            issues: parsed.error.issues,
            requestId: request.id,
          },
        });
      }

      const { filter, category, sort, page, limit, cursor } = parsed.data;
      const rawQuery = request.query as { page?: unknown; cursor?: unknown };
      const keyset = rawQuery.page === undefined && rawQuery.cursor === undefined;

      const baseKey = marketsListKey(filter, category, sort, page, limit);
      const key = cursor
        ? `${baseKey}:cursor:${cursor}`
        : keyset
          ? `${baseKey}:keyset`
          : baseKey;
      const ttl =
        filter === "active" ? MARKETS_ACTIVE_TTL : MARKETS_DEFAULT_TTL;
      const cancellableDb = withCancellation(
        db,
        request.abortSignal,
        "GET /api/markets",
      );

            const result = redis
        ? await getOrSet(redis, key, ttl, () =>
            getMarkets({ filter, category, sort, page, limit, cursor, keyset }, cancellableDb)
          )
        : await getMarkets({ filter, category, sort, page, limit, cursor, keyset }, cancellableDb);

      const body = {
        markets: result.rows,
        total: result.total,
        page: result.page,
        limit: result.limit,
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      };

      const etag = computeEtag(body);
      reply.header("ETag", etag);
      reply.header("Cache-Control", cacheControlPublic(ttl));

      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
        return reply.status(304).send();
      }

      return reply.status(200).send(body);
    }
  );

  // ── GET /api/markets/resolution-status ────────────────────────────────────
  // Issue #645: honest, user-facing signal that market resolution is running
  // late (usually an oracle-aggregator outage). Static path — Fastify matches
  // it ahead of `/api/markets/:id`.
  app.get(
    `${basePath}/markets/resolution-status`,
    {
      schema: {
        summary: "Whether market resolution is currently delayed",
        tags: ["markets"],
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            properties: {
              status: {
                type: "string",
                enum: ["on_time", "delayed", "stalled"],
                description:
                  "on_time: resolutions current. delayed: some markets overdue. stalled: overdue for a long time — assume an outage.",
              },
              overdueMarkets: { type: "number" },
              oldestOverdueSeconds: { type: ["number", "null"] },
              delayedMarketIds: { type: "array", items: { type: "number" } },
              graceSeconds: { type: "number" },
              checkedAt: { type: "string" },
            },
            required: [
              "status",
              "overdueMarkets",
              "oldestOverdueSeconds",
              "delayedMarketIds",
              "graceSeconds",
              "checkedAt",
            ],
          },
        },
      },
    },
    async (_request, reply) => {
      const status = await getResolutionDelayStatus(db);
      // Short cache — this is a coarse signal and the query hits `markets`.
      reply.header("Cache-Control", cacheControlPublic(30));
      return reply.status(200).send(status);
    }
  );

  // ── GET /api/markets/unmappable ────────────────────────────────────────────
  // Issue #745: markets no adapter can resolve must be found well before
  // expiry, not at it. Static path — Fastify matches it ahead of
  // `/api/markets/:id`.
  //
  // The backend does not hold the oracle's adapter rules, so it reports the
  // *candidate set* — open, un-cancelled markets ordered by how soon they
  // expire — and the caller classifies them. Duplicating an adapter list into
  // SQL would let the two drift apart silently, which is the failure this
  // endpoint exists to prevent.
  app.get(
    `${basePath}/markets/unmappable`,
    {
      schema: {
        summary: "Open markets that may be unresolvable, soonest to expire first",
        description:
          "Candidate set for the oracle's mappability sweep (#745). The backend does not know which markets " +
          "an adapter can query, so it returns open, un-cancelled markets ordered by end_time ascending. " +
          "Markets already past end_time lead the list: they are the ones holding stakes with no resolution path.",
        tags: ["markets"],
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            properties: {
              candidates: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    id: { type: "string" },
                    question: { type: "string" },
                    category: { type: "string" },
                    end_time: { type: "string", description: "Epoch seconds" },
                  },
                  required: ["id", "question", "category", "end_time"],
                },
              },
              checked: { type: "number", description: "Candidates returned" },
              windowSeconds: { type: "number" },
              includePastExpiry: { type: "boolean" },
              checkedAt: { type: "string" },
            },
            required: ["candidates", "checked", "windowSeconds", "includePastExpiry", "checkedAt"],
          },
        },
      },
    },
    async (_request, reply) => {
      // Short cache: this drives a periodic sweep, not a user-facing view, and
      // an operator running it repeatedly should not hammer `markets`.
      reply.header("Cache-Control", cacheControlPublic(60));
      return getUnmappableCandidates(db);
    }
  );

  // ── GET /api/markets/search (#1169) ────────────────────────────────────────
  // Keyword search over market questions. Static path — Fastify matches it
  // ahead of `/api/markets/:id`.
  app.get(
    `${basePath}/markets/search`,
    {
      schema: {
        summary: "Search markets by keyword in the question text",
        description:
          "Full-text search over market questions, ranked by relevance. Returns the same market shape as the list endpoint.",
        tags: ["markets"],
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            q: {
              type: "string",
              description: "Search keywords. Required, non-empty, and at most 100 characters after trimming.",
            },
            page: {
              type: "integer",
              minimum: 1,
              description: `Page number (1-indexed). (page - 1) × limit must not exceed ${MAX_PAGINATION_OFFSET}; use cursor-based pagination for deeper results.`,
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: MAX_PAGINATION_LIMIT,
              description: `Results per page (maximum ${MAX_PAGINATION_LIMIT})`,
            },
          },
          required: ["q"],
        },
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            properties: {
              markets: { type: "array", items: marketResponseSchema },
              total: { type: "number" },
              page: { type: "number" },
              limit: { type: "number" },
            },
            required: ["markets", "total", "page", "limit"],
          },
          400: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const rawQuery = (request.query as { q?: unknown }).q;
      const normalised =
        typeof rawQuery === "string" ? normaliseSearchQuery(rawQuery) : null;

      if (
        normalised === null ||
        normalised.length > MARKET_SEARCH_MAX_QUERY_LENGTH
      ) {
        return reply.status(400).send({
          error: {
            code: "BAD_REQUEST",
            message: "q is required and must be a non-empty query of at most 100 characters",
            requestId: request.id,
          },
        });
      }

      const parsed = searchQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: "BAD_REQUEST",
            message: parsed.error.issues[0]?.message ?? "Invalid query parameters",
            requestId: request.id,
          },
        });
      }

      const { page, limit } = parsed.data;
      const ttl = CACHE_TTLS.marketsSearch;
      const cancellableDb = withCancellation(
        db,
        request.abortSignal,
        "GET /api/markets/search",
      );

      const loader = () =>
        searchMarkets({ query: normalised, page, limit }, cancellableDb);
      const result = redis
        ? await getOrSet(redis, marketsSearchKey(normalised, page, limit), ttl, loader)
        : await loader();

      reply.header("Cache-Control", cacheControlPublic(ttl));
      return reply.status(200).send({
        markets: result.rows,
        total: result.total,
        page: result.page,
        limit: result.limit,
      });
    }
  );

  // ── GET /api/markets/:id/odds ─────────────────────────────────────────────
  app.get<{ Params: MarketParams }>(
    `${basePath}/markets/:id/odds`,
    {
      schema: {
        summary: "Get derived odds and implied probabilities for a market",
        tags: ["markets"],
        params: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "Positive integer market id" },
          },
          required: ["id"],
        },
                response: {
          200: {
            ...oddsResponseSchema,
            headers: {
              "Cache-Control": {
                type: "string",
                description:
                  "Cache directives for this response. " +
                  "`max-age` mirrors the server-side Redis odds TTL (30s).",
                example: "public, max-age=30, stale-while-revalidate=30",
              },
            },
          },
          400: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
        async (request, reply) => {
      const id = parsePositiveInteger(request.params.id);
      if (id === null) {
        throw badRequest("id must be a positive integer");
      }

      const calculateOddsPayload = async () => {
        const market = redis
          ? await getOrSet(redis, marketKey(id), MARKET_DETAIL_TTL, () => getMarketById(id, db))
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
          const yesRatio = Number((yesStroops * SCALE) / totalPoolStroops) / 1_000_000_000;
          const noRatio = Number((noStroops * SCALE) / totalPoolStroops) / 1_000_000_000;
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

      reply.header("Cache-Control", cacheControlPublic(ODDS_TTL));
      return redis
        ? getOrSet(redis, oddsKey(id), ODDS_TTL, calculateOddsPayload)
        : calculateOddsPayload();
    }
  );

  // ── GET /api/markets/:id ──────────────────────────────────────────────────
  app.get<{ Params: MarketParams }>(
    `${basePath}/markets/:id`,
    {
      schema: {
        summary: "Get details of a market from its ID",
        tags: ["markets"],
        params: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "Positive integer market id" },
          },
          required: ["id"],
        },
                response: {
          200: {
            ...marketResponseSchema,
            headers: {
              "Cache-Control": {
                type: "string",
                description:
                  "Cache directives for this response. " +
                  "`max-age` mirrors the server-side Redis market-detail TTL (30s).",
                example: "public, max-age=30, stale-while-revalidate=30",
              },
            },
          },
          400: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
        async (request, reply) => {
      const id = parsePositiveInteger(request.params.id);
      if (id === null) {
        throw badRequest("id must be a positive integer");
      }

      const cancellableDb = withCancellation(
        db,
        request.abortSignal,
        "GET /api/markets/:id",
      );
      const loader = () => getMarketById(id, cancellableDb);
      const market = redis
        ? await getOrSet(redis, marketKey(id), MARKET_DETAIL_TTL, loader)
        : await loader();

      if (!market) {
        throw notFound("Market not found");
      }

      reply.header("Cache-Control", cacheControlPublic(MARKET_DETAIL_TTL));
      return market;
    }
  );

  // ── GET /api/markets/:id/bets ─────────────────────────────────────────────
  // Cache: betsKey(id), TTL = 30s (#113).
  // Invalidated by invalidateOnMarketResolved / invalidateOnBetPlaced.
  app.get<{ Params: MarketParams }>(
    `${basePath}/markets/:id/bets`,
    {
      schema: {
        summary: "List bets for a market, paginated",
        tags: ["markets"],
        params: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "Positive integer market id" },
          },
          required: ["id"],
        },
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            page: {
              type: "integer",
              minimum: 1,
              description: `Page number (1-indexed). (page - 1) × limit must not exceed ${MAX_PAGINATION_OFFSET}; use cursor-based pagination for deeper results.`,
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: MAX_PAGINATION_LIMIT,
              description: `Results per page (maximum ${MAX_PAGINATION_LIMIT})`,
            },
            cursor: {
              type: "string",
              description: "Opaque keyset cursor returned by a previous request.",
            },
          },
        },
                response: {
          200: {
            type: "object",
            additionalProperties: false,
            headers: {
              "Cache-Control": {
                type: "string",
                description:
                  "Cache directives for this response. " +
                  "`max-age` mirrors the server-side Redis bets TTL (30s). " +
                  "Public blockchain data; safe for shared caches.",
                example: "public, max-age=30, stale-while-revalidate=30",
              },
            },
            properties: {
              bets: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    market_id: { type: "string" },
                    bettor: { type: "string" },
                    net_amount: { type: "string" },
                    gross_amount: { type: "string" },
                    is_yes: { type: "boolean" },
                    claimed: { type: "boolean" },
                    created_at: { type: "string", format: "date-time" },
                  },
                  required: [
                    "market_id",
                    "bettor",
                    "net_amount",
                    "gross_amount",
                    "is_yes",
                    "claimed",
                    "created_at",
                  ],
                },
              },
              total: { type: "number" },
              page: { type: "number" },
              limit: { type: "number" },
              totalPages: { type: "number" },
              nextCursor: { type: "string" },
            },
            required: ["bets", "total", "limit"],
          },
          400: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
        async (request, reply) => {
      const id = parsePositiveInteger(request.params.id);
      if (id === null) {
        throw badRequest("id must be a positive integer");
      }

      const query = request.query as { page?: number; limit?: number; cursor?: string };
      const cursor = query.cursor;
      const keyset = query.page === undefined && cursor === undefined;
      const page = Math.max(1, query.page ?? 1);
      const limit = Math.min(MAX_PAGINATION_LIMIT, Math.max(1, query.limit ?? 50));
      const offset = (page - 1) * limit;
      if (!cursor && offset > MAX_PAGINATION_OFFSET) {
        throw badRequest(
          `Requested page produces offset ${offset}, above the maximum ${MAX_PAGINATION_OFFSET}. Use cursor-based pagination for deeper results.`,
        );
      }

      const cancellableDb = withCancellation(
        db,
        request.abortSignal,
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
      const key = cursor
        ? `${betsKey(id)}:cursor:${cursor}`
        : keyset
          ? `${betsKey(id)}:keyset`
          : betsKey(id);
      const loader = () => cursor || keyset
        ? getBetsByMarketKeyset(id, limit, cursor, cancellableDb)
        : getBetsByMarketFromDb(id, page, limit, cancellableDb);

      reply.header("Cache-Control", cacheControlPublic(BETS_TTL));
      return redis ? getOrSet(redis, key, BETS_TTL, loader) : loader();
    },
  );

  // ── GET /api/v1/categories (#1174) ────────────────────────────────────────
  // Lets the frontend render category filters from data instead of a
  // hard-coded list. Counts are cached for CATEGORIES_TTL; the indexer drops
  // the cache entry when a market is created, resolved or cancelled.
  app.get(
    `${basePath}/categories`,
    {
      schema: {
        summary: "Market categories with open and total market counts",
        description:
          "Every market category with the number of open markets (not resolved, not cancelled, " +
          "end time in the future) and the total number of indexed markets. Categories from the " +
          "contract's category set are always listed, with zero counts when they have no markets; " +
          "any other category found on an indexed market is appended.",
        tags: ["markets"],
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            headers: {
              "Cache-Control": {
                type: "string",
                description: `Public, max-age=${CACHE_TTLS.categories} (mirrors the server-side cache).`,
                example: `public, max-age=${CACHE_TTLS.categories}, stale-while-revalidate=${CACHE_TTLS.categories}`,
              },
              ETag: { type: "string", description: "Strong ETag for conditional GET (RFC 7232)." },
            },
            properties: {
              categories: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    name: { type: "string" },
                    openMarkets: { type: "number" },
                    totalMarkets: { type: "number" },
                  },
                  required: ["name", "openMarkets", "totalMarkets"],
                },
              },
            },
            required: ["categories"],
          },
          304: { type: "null", description: "Not Modified" },
        },
      },
    },
    async (request, reply) => {
      const loader = async () => ({ categories: await getCategoryCounts(db) });
      const body = redis
        ? await getOrSet(redis, categoriesKey(), CATEGORIES_TTL, loader)
        : await loader();

      const etag = computeEtag(body);
      reply.header("ETag", etag);
      reply.header("Cache-Control", cacheControlPublic(CATEGORIES_TTL));

      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
        return reply.status(304).send();
      }
      return reply.status(200).send(body);
    },
  );
}
