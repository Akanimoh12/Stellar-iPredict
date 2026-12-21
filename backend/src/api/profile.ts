import { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import { pool } from "../db/pool.js";
import { getBetsByBettor } from "../db/bets.js";
import { normalizeAddress } from "../lib/address.js";

const betResponseSchema = {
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
} as const;

const profileResponseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    bets: { type: "array", items: betResponseSchema },
    points: { type: "string" },
    won_bets: { type: "number" },
    lost_bets: { type: "number" },
  },
  required: ["bets", "points", "won_bets", "lost_bets"],
} as const;

const profileErrorResponseSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    error: { type: "string" },
    message: { type: "string" },
  },
  required: ["error", "message"],
} as const;

// Paths are relative to the API prefix applied by the route index — see
// `registerApiRoutes` in ./index.ts.
export const profileRoutes: FastifyPluginAsync = async (server: FastifyInstance) => {
  server.get<{ Params: { address: string } }>(
    "/profile/:address",
    {
      schema: {
        summary: "User profile and bets",
        tags: ["leaderboard"],
        response: {
          200: profileResponseSchema,
          400: profileErrorResponseSchema,
          500: profileErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const { address } = request.params;

      let normalizedAddress: string;
      try { normalizedAddress = normalizeAddress(address); } catch {
        return reply.status(400).send({
          error: "Bad Request",
          message: "Invalid Stellar address format",
        });
      }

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
