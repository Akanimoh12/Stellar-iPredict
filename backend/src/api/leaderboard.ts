import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { z } from "zod";
import { getLeaderboard, getLeaderboardTotal } from "../db/leaderboard.js";
import { getOrSet } from "../cache/cacheAside.js";
import { cacheKey, CACHE_TTLS, leaderboardKey } from "../cache/cacheKeys.js";
import { cacheControlPublic } from "../cache/cacheControl.js";
import { MAX_PAGINATION_LIMIT, MAX_PAGINATION_OFFSET } from "../lib/pagination.js";
import { computeEtag, matchesIfNoneMatch } from "../lib/etag.js";

const leaderboardQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).max(
    MAX_PAGINATION_OFFSET,
    `offset must not exceed ${MAX_PAGINATION_OFFSET}; use cursor-based pagination for deeper results`,
  ).default(0),
  limit: z.coerce.number().int().min(1).max(MAX_PAGINATION_LIMIT).default(20),
  sort: z.enum(["points", "bets"]).default("points"),
}).strict();

// TTL in seconds — sourced from CACHE_TTLS so the header and Redis TTL
// never drift apart (#480).
const LEADERBOARD_CACHE_TTL = CACHE_TTLS.leaderboardTop20;

function leaderboardQueryKey(
  offset: number,
  limit: number,
  sort: string
): string {
  return cacheKey("leaderboard", `${sort}:${limit}:${offset}`);
}

const leaderboardResponseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    players: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          address: { type: "string" },
          display_name: { type: ["string", "null"] },
          points: { type: "string" },
          won_bets: { type: "number" },
          lost_bets: { type: "number" },
          updated_at: { type: "string" },
        },
        required: [
          "address",
          "display_name",
          "points",
          "won_bets",
          "lost_bets",
          "updated_at",
        ],
      },
    },
    total: { type: "number" },
  },
  required: ["players", "total"],
} as const;

const leaderboardErrorResponseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    code: { type: "string" },
    message: { type: "string" },
    issues: { type: "array" },
    requestId: { type: "string" },
  },
  required: ["code", "message", "requestId"],
} as const;

export function registerLeaderboardRoutes(
  server: FastifyInstance,
  pool: Pool,
  redis?: Redis,
  basePath = "/api",
): void {
    server.get(
    `${basePath}/leaderboard`,
    {
      attachValidation: true,
      preValidation: async (request, reply) => {
        const query = request.query as Record<string, unknown>;
        const unknownParameter = Object.keys(query).find(
          (key) => key !== "offset" && key !== "limit" && key !== "sort",
        );
        if (unknownParameter) {
          return reply.status(400).send({
            code: "BAD_REQUEST",
            message: `Unknown query parameter: ${unknownParameter}`,
            issues: [],
          });
        }
      },
      schema: {
        summary: "Leaderboard rankings",
        description:
          "Returns a paginated leaderboard of top players by points or bet count. " +
          "This is aggregate, non-user-specific data safe for shared caches.",
        tags: ["leaderboard"],
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            offset: { type: "integer", minimum: 0, description: `Pagination offset (maximum ${MAX_PAGINATION_OFFSET}; use cursor-based pagination for deeper results)` },
            limit: { type: "integer", minimum: 1, maximum: MAX_PAGINATION_LIMIT, description: `Page size (maximum ${MAX_PAGINATION_LIMIT})` },
            sort: { type: "string", enum: ["points", "bets"], description: "Sort field" },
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
                  "Cache directives. max-age mirrors the server-side Redis TTL (60s).",
                example: "public, max-age=60, stale-while-revalidate=60",
              },
            },
            properties: {
              players: { type: "array", items: { type: "object", additionalProperties: true } },
              total: { type: "number" },
            },
            required: ["players", "total"],
          },
          304: { type: "null", description: "Not modified — ETag matched" },
          400: {
            type: "object",
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              issues: { type: "array", items: { type: "object", additionalProperties: true } },
            },
            required: ["code", "message"],
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = leaderboardQuerySchema.safeParse(request.query);

      if (!parsed.success) {
        const unknownIssue = parsed.error.issues.find(
          (issue) => issue.code === "unrecognized_keys",
        );
        const unknownParameter = unknownIssue?.keys[0];
        return reply.status(400).send({
          code: "BAD_REQUEST",
          message: unknownParameter
            ? `Unknown query parameter: ${unknownParameter}`
            : "Invalid leaderboard query parameters",
          issues: parsed.error.issues,
        });
      }

      const { offset, limit, sort } = parsed.data;
      const key =
        offset === 0 && limit === 20 && sort === "points"
          ? leaderboardKey()
          : leaderboardQueryKey(offset, limit, sort);

      const loader = () =>
        Promise.all([
          getLeaderboard(pool, parsed.data),
          getLeaderboardTotal(pool),
        ]);

      const [players, total] = redis
        ? await getOrSet(redis, key, LEADERBOARD_CACHE_TTL, loader)
        : await loader();

      const body = { players, total };
      const etag = computeEtag(body);
      reply.header("ETag", etag);

      if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
        return reply.status(304).send();
      }

      reply.header("Cache-Control", cacheControlPublic(LEADERBOARD_CACHE_TTL));
      return reply.status(200).send(body);
    },
  );
}
