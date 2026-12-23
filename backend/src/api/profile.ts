import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { Readable } from "node:stream";
import { z } from "zod";

import type { Redis } from "ioredis";

import { pool } from "../db/pool.js";
import { getBetsByBettor, getBetsByBettorPaginated, getBetsByBettorKeyset, getClaimableBets } from "../db/bets.js";
import { getReferralStats } from "../db/referrals.js";
import type { Queryable } from "../db/markets.js";
import { cacheControlNoStore } from "../cache/cacheControl.js";
import { getOrSet } from "../cache/cacheAside.js";
import { claimableKey, CACHE_TTLS } from "../cache/cacheKeys.js";
import { MAX_PAGINATION_LIMIT, MAX_PAGINATION_OFFSET } from "../lib/pagination.js";
import { badRequest } from "../lib/errors.js";
import { INVALID_ADDRESS_MESSAGE, isValidAddress, normalizeAddress } from "../lib/address.js";
import { stroopsToXlm, xlmToStroops } from "../lib/amount.js";

const profileBetsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGINATION_LIMIT).default(20),
  cursor: z.string().min(1).optional(),
});

const BETS_CSV_PAGE_SIZE = 100;
const BETS_CSV_HEADER = [
  "market_question",
  "side",
  "amount",
  "payout",
  "created_at",
  "resolved_at",
] as const;

interface BetCsvRow {
  market_id: string;
  question: string;
  net_amount: string;
  gross_amount: string;
  is_yes: boolean;
  outcome: boolean | null;
  cancelled: boolean;
  resolved: boolean;
  total_yes: string;
  total_no: string;
  created_at: Date;
  resolved_at: Date | null;
}

function csvCell(value: string): string {
  if (!/[",\r\n]/.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

function csvLine(values: readonly string[]): string {
  return values.map(csvCell).join(",");
}

function betPayout(row: BetCsvRow): string {
  if (row.cancelled) {
    return row.gross_amount;
  }
  if (!row.resolved || row.outcome === null) {
    return stroopsToXlm(0n);
  }

  const yes = xlmToStroops(row.total_yes);
  const no = xlmToStroops(row.total_no);
  const winningSide = row.outcome ? yes : no;
  if (row.is_yes !== row.outcome || winningSide <= 0n) {
    return stroopsToXlm(0n);
  }

  const payout = (xlmToStroops(row.net_amount) * (yes + no)) / winningSide;
  return stroopsToXlm(payout);
}

async function* streamBetsCsv(db: Queryable, address: string): AsyncGenerator<string> {
  yield `${csvLine(BETS_CSV_HEADER)}\r\n`;

  let offset = 0;
  while (true) {
    const { rows } = await db.query<BetCsvRow>(
      `SELECT b.market_id::text AS market_id,
              m.question,
              b.net_amount,
              b.gross_amount,
              b.is_yes,
              m.outcome,
              m.cancelled,
              m.resolved,
              m.total_yes,
              m.total_no,
              b.created_at,
              CASE
                WHEN m.resolved = TRUE OR m.cancelled = TRUE
                  THEN COALESCE(settled.created_at, m.updated_at)
                ELSE NULL
              END AS resolved_at
         FROM bets b
         JOIN markets m ON m.id = b.market_id
         LEFT JOIN LATERAL (
           SELECT e.created_at
             FROM events e
            WHERE e.market_id = m.id
              AND e.event_type IN ('market_resolved', 'market_cancelled')
            ORDER BY e.ledger_seq DESC
            LIMIT 1
         ) settled ON TRUE
        WHERE b.bettor = $1
        ORDER BY b.created_at DESC, b.market_id DESC
        LIMIT $2 OFFSET $3`,
      [address, BETS_CSV_PAGE_SIZE, offset],
    );

    for (const row of rows) {
      yield `${csvLine([
        row.question,
        row.is_yes ? "YES" : "NO",
        row.net_amount,
        betPayout(row),
        row.created_at.toISOString(),
        row.resolved_at?.toISOString() ?? "",
      ])}\r\n`;
    }

    if (rows.length < BETS_CSV_PAGE_SIZE) return;
    offset += rows.length;
  }
}

const badRequestResponseSchema = {
  type: "object",
  additionalProperties: true,
  properties: {
    type: { type: "string" },
    title: { type: "string" },
    status: { type: "number" },
    instance: { type: "string" },
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        requestId: { type: "string" },
        details: {
          type: "array",
          items: {
            type: "object",
            properties: {
              field: { type: "string" },
              message: { type: "string" },
            },
            required: ["field", "message"],
          },
        },
      },
      required: ["code", "message", "requestId"],
    },
  },
  required: ["type", "title", "status", "instance", "error"],
} as const;

function normalizeRequestAddress(address: string): string {
  if (!isValidAddress(address)) {
    throw badRequest(INVALID_ADDRESS_MESSAGE);
  }
  return normalizeAddress(address);
}

const referralsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_PAGINATION_LIMIT).default(20),
});

const userDataCacheHeader = {
  "Cache-Control": {
    type: "string",
    description: "Always no-store: user-specific data must never sit in a shared cache.",
    example: "no-store, no-cache, must-revalidate, private",
  },
} as const;

/** Redis decorated onto the root instance by buildServer, when configured. */
function redisFrom(server: FastifyInstance): Redis | undefined {
  return server.hasDecorator("redis")
    ? ((server as unknown as { redis?: Redis }).redis ?? undefined)
    : undefined;
}

// Paths are relative to the API prefix applied by the route index — see
// `registerApiRoutes` in ./index.ts.
export const profileRoutes: FastifyPluginAsync = async (server: FastifyInstance) => {
  const redis = redisFrom(server);
  // The pool buildServer was given, as the oracle routes use; the module pool
  // otherwise.
  const decoratedPool = server.hasDecorator("pool")
    ? (server as unknown as { pool?: Queryable | null }).pool
    : undefined;
  const db: Queryable = decoratedPool ?? pool;

  // Profile enumeration is intentionally stricter than the API default. The
  // global limiter reads this route config and keys its bucket by client.
  const profileRouteConfig = { rateLimit: { requests: 20, window: 60 } };

  // ── GET /api/v1/profile/:address/claimable (#1172) ─────────────────────────
  server.get<{ Params: { address: string } }>(
    "/profile/:address/claimable",
    {
      config: profileRouteConfig,
      schema: {
        summary: "Positions a user can still claim",
        description:
          "Unclaimed bets on resolved markets and refundable stakes on cancelled markets, newest " +
          "resolution first. `kind` is `winnings` (XLM payout, computed as the contract does), " +
          "`rewards` (losing side: points and tokens only, amount 0) or `refund` (cancelled market: " +
          "the gross stake). A position disappears once its claim event is indexed. Cached per " +
          `address for up to ${CACHE_TTLS.claimable}s server-side and evicted by the indexer on claim ` +
          "events; the HTTP response itself is never cacheable.",
        tags: ["markets"],
        params: {
          type: "object",
          additionalProperties: false,
          properties: { address: { type: "string", description: "A Stellar public key." } },
          required: ["address"],
        },
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            headers: userDataCacheHeader,
            properties: {
              claimable: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    market_id: { type: "string" },
                    question: { type: "string" },
                    kind: { type: "string", enum: ["winnings", "rewards", "refund"] },
                    amount: { type: "string", description: "XLM, 7 decimal places." },
                    resolved_at: { type: ["string", "null"], format: "date-time" },
                  },
                  required: ["market_id", "question", "kind", "amount", "resolved_at"],
                },
              },
              total: { type: "number" },
            },
            required: ["claimable", "total"],
          },
          400: badRequestResponseSchema,
        },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", cacheControlNoStore());
      const address = normalizeRequestAddress(request.params.address);

      try {
        const loader = async () => {
          const claimable = await getClaimableBets(db, address);
          return { claimable, total: claimable.length };
        };
        const body = redis
          ? await getOrSet(redis, claimableKey(address), CACHE_TTLS.claimable, loader)
          : await loader();
        return reply.status(200).send(body);
      } catch (error) {
        server.log.error(error);
        return reply.status(500).send({
          error: "Internal Server Error",
          message: "Failed to fetch claimable positions",
        });
      }
    },
  );

  // ── GET /api/v1/profile/:address/referrals (#1173) ─────────────────────────
  server.get<{ Params: { address: string }; Querystring: { page?: number; limit?: number; cursor?: string } }>(
    "/profile/:address/referrals",
    {
      config: profileRouteConfig,
      schema: {
        summary: "A user's referral count, earnings and referred addresses",
        description:
          "Indexed referral stats. `referralCount` matches the referral registry's " +
          "`get_referral_count` and `totalEarningsStroops` matches `get_earnings`; `totalEarnings` " +
          "is the same amount in XLM. `referrals` is a page of referred addresses, newest first, " +
          "with the time the indexer recorded each registration.",
        tags: ["markets"],
        params: {
          type: "object",
          additionalProperties: false,
          properties: { address: { type: "string", description: "A Stellar public key." } },
          required: ["address"],
        },
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            page: { type: "integer", minimum: 1, default: 1 },
            limit: { type: "integer", minimum: 1, maximum: MAX_PAGINATION_LIMIT, default: 20 },
            cursor: { type: "string", description: "Opaque keyset cursor returned by a previous request." },
          },
        },
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            headers: userDataCacheHeader,
            properties: {
              referralCount: { type: "number" },
              totalEarnings: { type: "string", description: "XLM, 7 decimal places." },
              totalEarningsStroops: { type: "string", description: "Stroops, as get_earnings returns." },
              referrals: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    address: { type: "string" },
                    joined_at: { type: "string", format: "date-time" },
                  },
                  required: ["address", "joined_at"],
                },
              },
              page: { type: "number" },
              limit: { type: "number" },
              totalPages: { type: "number" },
            },
            required: [
              "referralCount",
              "totalEarnings",
              "totalEarningsStroops",
              "referrals",
              "page",
              "limit",
              "totalPages",
            ],
          },
          400: badRequestResponseSchema,
        },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", cacheControlNoStore());
      const address = normalizeRequestAddress(request.params.address);

      const parsedQuery = referralsQuerySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        throw badRequest("Invalid pagination parameters");
      }
      const { page, limit } = parsedQuery.data;
      if ((page - 1) * limit > MAX_PAGINATION_OFFSET) {
        throw badRequest(
          `Requested page produces offset ${(page - 1) * limit}, above the maximum ${MAX_PAGINATION_OFFSET}.`,
        );
      }

      try {
        return reply.status(200).send(await getReferralStats(db, address, page, limit));
      } catch (error) {
        server.log.error(error);
        return reply.status(500).send({
          error: "Internal Server Error",
          message: "Failed to fetch referral stats",
        });
      }
    },
  );

  server.get<{ Params: { address: string }; Querystring: { page?: number; limit?: number } }>(
    "/profile/:address/bets",
    {
      config: profileRouteConfig,
      schema: {
        summary: "Get a user's paginated bet history",
        description:
          "Returns the bets placed by a Stellar address, newest first. " +
          "This user-specific response is never cached.",
        tags: ["markets"],
        params: {
          type: "object",
          additionalProperties: false,
          properties: {
            address: { type: "string", description: "A Stellar public key." },
          },
          required: ["address"],
        },
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            page: { type: "integer", minimum: 1, default: 1 },
            limit: { type: "integer", minimum: 1, maximum: MAX_PAGINATION_LIMIT, default: 20 },
          },
        },
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            headers: {
              "Cache-Control": {
                type: "string",
                description: "Always no-store for user-specific betting history.",
                example: "no-store, no-cache, must-revalidate, private",
              },
            },
            properties: {
              bets: { type: "array", items: { type: "object", additionalProperties: true } },
              total: { type: "number" },
              page: { type: "number" },
              limit: { type: "number" },
              totalPages: { type: "number" },
              nextCursor: { type: "string" },
            },
            required: ["bets", "total", "limit"],
          },
          400: badRequestResponseSchema,
        },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", cacheControlNoStore());

      const normalizedAddress = normalizeRequestAddress(request.params.address);

      const parsedQuery = profileBetsQuerySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        throw badRequest("Invalid pagination parameters");
      }
      const { page, limit, cursor } = parsedQuery.data;
      const rawQuery = request.query as { page?: unknown; cursor?: unknown };
      const keyset = rawQuery.page === undefined && rawQuery.cursor === undefined;
      const offset = (page - 1) * limit;
      if (!cursor && !keyset && offset > MAX_PAGINATION_OFFSET) {
        throw badRequest(
          `Requested page produces offset ${offset}, above the maximum ${MAX_PAGINATION_OFFSET}.`,
        );
      }

      try {
        const result = cursor || keyset
          ? await getBetsByBettorKeyset(pool, normalizedAddress, limit, cursor)
          : await getBetsByBettorPaginated(pool, normalizedAddress, page, limit);
        return reply.status(200).send(result);
      } catch (error) {
        server.log.error(error);
        return reply.status(500).send({
          error: "Internal Server Error",
          message: "Failed to fetch user bet history",
        });
      }
    },
  );

  server.get<{ Params: { address: string } }>(
    "/profile/:address/bets.csv",
    {
      config: profileRouteConfig,
      schema: {
        summary: "Stream a user's complete bet history as CSV",
        description:
          "Streams every bet for a Stellar address, newest first. " +
          "The CSV includes the market question, side, net amount, computed payout, " +
          "bet creation time and resolution time.",
        tags: ["markets"],
        params: {
          type: "object",
          additionalProperties: false,
          properties: {
            address: { type: "string", description: "A Stellar public key." },
          },
          required: ["address"],
        },
        response: {
          200: {
            type: "string",
            description: "A streamed CSV document.",
          },
          400: badRequestResponseSchema,
        },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", cacheControlNoStore());
      const address = normalizeRequestAddress(request.params.address);

      reply
        .header("Content-Disposition", `attachment; filename="${address}-bets.csv"`)
        .type("text/csv; charset=utf-8");

      return reply.status(200).send(Readable.from(streamBetsCsv(db, address)));
    },
  );

  server.get<{ Params: { address: string } }>(
    "/profile/:address",
    {
      config: profileRouteConfig,
      schema: {
        summary: "Get a user's profile: their bets and leaderboard stats",
        description:
          "Returns public leaderboard aggregates (points, wins, losses) and " +
          "the bet history for the given Stellar address. " +
          "**This is user-specific data — the response is marked no-store " +
          "and must never be cached by a shared proxy or CDN.**",
        tags: ["markets"],
        params: {
          type: "object",
          additionalProperties: false,
          properties: {
            address: {
              type: "string",
              description: "A Stellar public key (G…, 56 Base32 characters).",
            },
          },
          required: ["address"],
        },
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            headers: {
              "Cache-Control": {
                type: "string",
                description:
                  "Always `no-store, no-cache, must-revalidate, private` — " +
                  "this endpoint returns user-specific betting history and " +
                  "must never be cached by a shared intermediary.",
                example: "no-store, no-cache, must-revalidate, private",
              },
            },
            properties: {
              bets: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    market_id: { type: ["number", "string"] },
                    bettor: { type: "string" },
                    net_amount: { type: "string" },
                    gross_amount: { type: "string" },
                    is_yes: { type: "boolean" },
                    claimed: { type: "boolean" },
                    created_at: { type: "string" },
                  },
                  required: ["market_id", "bettor", "net_amount", "gross_amount", "is_yes", "claimed", "created_at"],
                },
              },
              points: { type: "string" },
              won_bets: { type: "number" },
              lost_bets: { type: "number" },
            },
            required: ["bets", "points", "won_bets", "lost_bets"],
          },
          400: badRequestResponseSchema,
        },
      },
    },
    async (request, reply) => {
      // User-specific data: never cache, even in the browser.
      reply.header("Cache-Control", cacheControlNoStore());

      const { address } = request.params;

      const normalizedAddress = normalizeRequestAddress(address);

      try {
        // Fetch user bets using existing DB method
        const bets = await getBetsByBettor(pool, normalizedAddress);

        // Fetch user leaderboard aggregates (points, wins, losses)
        const lbQuery = `
          SELECT points, won_bets, lost_bets 
          FROM leaderboard 
          WHERE address = $1;
        `;
        const lbResult = await pool.query(lbQuery, [normalizedAddress]);
        const lbStats = lbResult.rows[0];

        // Construct standard profile response, falling back to 0/empty 
        // for addresses with no existing records as per documented choice.
        const profile = {
          bets: bets || [],
          points: lbStats?.points || "0",
          won_bets: lbStats?.won_bets || 0,
          lost_bets: lbStats?.lost_bets || 0,
        };

        return reply.status(200).send(profile);
      } catch (error) {
        server.log.error(error);
        return reply.status(500).send({
          error: "Internal Server Error",
          message: "Failed to fetch user profile data",
        });
      }
    }
  );
};
