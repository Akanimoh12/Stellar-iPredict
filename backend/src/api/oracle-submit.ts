import crypto from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import {
  badRequest,
  unauthorized,
  conflict,
} from "../lib/errors.js";
import {
  logOracleSubmissionAttempt,
} from "../lib/log.js";
import {
  configureOracleAuthFailureThresholds,
  recordOracleAuthAttempt,
} from "../lib/oracleAuthFailures.js";
import {
  recordOracleSubmission,
  recordOracleSubmissionWithCount,
  getOracleSubmissionsCount,
  hasNonceBeenUsed,
  cleanupExpiredNonces,
  isRegisteredProvider,
  getIdempotencyRecord,
  storeIdempotencyRecord,
  cleanupExpiredIdempotencyKeys,
  type Queryable,
} from "../db/oracle.js";
import { getMarketById } from "../db/markets.js";
import { config } from "../config/index.js";
import { DEFAULT_DEV_API_KEY } from "../config/oracleApiKeys.js";
import {
  assertCredentialMayActFor,
  authenticateOracleRequest,
  compareSecretValues,
  extractApiKeyToken,
  reportOracleAuthFailure,
  tagged,
} from "./oracle-auth.js";
import type { OracleCredential } from "../config/oracleApiKeys.js";
import {
  outcomeSchema,
  verifyOracleSubmissionSignature,
} from "./oracle-signature.js";
const DEFAULT_ORACLE_THRESHOLD = 3;

const oracleSubmitBodySchema = z.object({
  marketId: z.number().int().positive(),
  outcome: outcomeSchema,
  signature: z.string().min(1),
  provider: z.string().min(1),
  bondAmount: z.union([z.string().min(1), z.number().positive()]).optional(),
  nonce: z.string().min(1).optional(),
  timestamp: z.number().int().positive().optional(),
});

export const ORACLE_SUBMIT_PATH = "/oracle/submit";
export const LEGACY_ORACLE_SUBMIT_PATH = "/api/oracle/submit";

/**
 * Oracle routes as a Fastify plugin for proper versioning.
 * Mounted under /api/v1 by the main API router.
 */
export const oracleRoutes: FastifyPluginAsync = async (routes) => {
  // Thresholds are configuration, not constants: a deployment that knows its
  // baseline (e.g. a provider that rotates keys on a schedule) can widen the
  // window rather than muting the alert (#576).
  configureOracleAuthFailureThresholds({
    windowMs: config.ORACLE_AUTH_FAILURE_WINDOW_SEC * 1000,
    minFailures: config.ORACLE_AUTH_FAILURE_MIN_COUNT,
    distributedSourceThreshold: config.ORACLE_AUTH_FAILURE_DISTINCT_SOURCES,
    cooldownMs: config.ORACLE_AUTH_FAILURE_COOLDOWN_SEC * 1000,
  });

  const pool = routes.hasDecorator("pool") ? (routes as any).pool : undefined;

  routes.post(
    "/oracle/submit",
    {
      config: {
        auth: "protected",
      },
      schema: {
        summary: "Provider submission intake",
        description:
          "Submit an oracle outcome for a market guarded by API-key auth with replay protection",
        tags: ["oracle"],
        security: [{ oracleApiKey: [] }],
        body: {
          type: "object",
          required: ["marketId", "outcome", "signature", "provider"],
          properties: {
            marketId: { type: "number" },
            outcome: {
              description: "Binary market outcome. Canonical form YES/NO; yes/no, true/false, y/n, 1/0 accepted (case-insensitive) and normalised.",
              anyOf: [{ type: "string" }, { type: "boolean" }],
            },
            signature: { type: "string" },
            provider: { type: "string" },
            bondAmount: { anyOf: [{ type: "string" }, { type: "number" }] },
            nonce: { type: "string" },
            timestamp: { type: "number" },
          },
        },
        response: {
          200: {
            type: "object",
            required: ["accepted", "count", "threshold", "submissionsNeeded"],
            properties: {
              accepted: { type: "boolean" },
              count: {
                type: "number",
                description: "Current number of accepted submissions for this market including this one",
              },
              threshold: {
                type: "number",
                description: "Configured submission threshold needed for consensus",
              },
              submissionsNeeded: {
                type: "number",
                description: "Remaining submissions needed to meet or exceed threshold",
              },
            },
          },
          400: {
            type: "object",
            required: ["error"],
            properties: {
              error: {
                type: "object",
                required: ["code", "message"],
                properties: {
                  code: { type: "string" },
                  message: { type: "string" },
                  requestId: { type: "string" },
                },
              },
            },
          },
          401: {
            type: "object",
            required: ["error"],
            properties: {
              error: {
                type: "object",
                required: ["code", "message"],
                properties: {
                  code: { type: "string" },
                  message: { type: "string" },
                  requestId: { type: "string" },
                },
              },
            },
          },
          409: {
            type: "object",
            required: ["error"],
            properties: {
              error: {
                type: "object",
                required: ["code", "message"],
                properties: {
                  code: { type: "string" },
                  message: { type: "string" },
                  requestId: { type: "string" },
                  marketId: { type: "number" },
                },
              },
            },
          },
          403: {
            type: "object",
            required: ["error"],
            properties: {
              error: {
                type: "object",
                required: ["code", "message"],
                properties: {
                  code: { type: "string" },
                  message: { type: "string" },
                  requestId: { type: "string" },
                },
              },
            },
          },
          404: {
            type: "object",
            required: ["error"],
            properties: {
              error: {
                type: "object",
                required: ["code", "message"],
                properties: {
                  code: { type: "string" },
                  message: { type: "string" },
                  requestId: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const db: Queryable = pool;
      const now = Date.now();

      // Counted before authenticating so the failure *share* has a
      // denominator: a provider retrying a wrong key all night should read as
      // a high failure rate, not an unknown one (#576).
      recordOracleAuthAttempt();

      let credential: OracleCredential;
      try {
        credential = authenticateOracleRequest(request.headers);
      } catch (error) {
        reportOracleAuthFailure(error, request);
        throw error;
      }

      const parsed = oracleSubmitBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: {
            code: "BAD_REQUEST",
            message: "Invalid request body",
            issues: parsed.error.issues,
            requestId: request.id,
          },
        });
      }

      const { marketId, outcome, signature, provider, bondAmount, nonce, timestamp } = parsed.data;

      // Identity binding (#429): the key decides which provider this request
      // may speak for. Checked before signature verification and before any
      // database read, so a key that is not entitled to this provider never
      // reaches the rest of the pipeline.
      try {
        assertCredentialMayActFor(credential, provider);
      } catch (error) {
        // A valid key naming the wrong provider is a misconfiguration, not a
        // guess â€” see the classifier in `oracleAuthFailures.ts`.
        reportOracleAuthFailure(error, request, { provider });
        throw error;
      }

      // Validate signature
      if (
        !verifyOracleSubmissionSignature(
          {
            marketId,
            outcome: String(outcome),
            provider,
            timestamp,
            nonce,
          },
          signature,
        )
      ) {
        logOracleSubmissionAttempt(
          {
            requestId: request.id,
            provider,
            marketId,
            outcome: "bad_signature",
            message: "Invalid signature for provider",
          },
          request.log,
        );
        throw unauthorized("Invalid signature for provider");
      }

      // Validate bond amount against configured minimum if provided
      if (bondAmount !== undefined) {
        const bondNumeric = Number(bondAmount);
        const minBondStroops = config.SUBMITTER_BOND_XLM * 10_000_000; // Convert XLM to stroops
        if (bondNumeric < minBondStroops) {
          throw badRequest(
            `Bond amount ${bondNumeric} stroops is below minimum ${minBondStroops} stroops (${config.SUBMITTER_BOND_XLM} XLM)`
          );
        }
      }

      // Replay protection: validate timestamp window
      if (timestamp !== undefined) {
        const timestampMs = timestamp * 1000;
        const windowMs = config.ORACLE_TIMESTAMP_WINDOW_SEC * 1000;

        if (Math.abs(now - timestampMs) > windowMs) {
          logOracleSubmissionAttempt(
            {
              requestId: request.id,
              provider,
              marketId,
              outcome: "bad_request",
              message: `Timestamp outside acceptance window`,
            },
            request.log,
          );
          throw badRequest(
            `Timestamp outside acceptance window of ${config.ORACLE_TIMESTAMP_WINDOW_SEC}s`,
          );
        }
      }

      // Replay protection: check nonce uniqueness
      if (nonce !== undefined) {
        const nonceUsed = await hasNonceBeenUsed(nonce, db);
        if (nonceUsed) {
          logOracleSubmissionAttempt(
            {
              requestId: request.id,
              provider,
              marketId,
              outcome: "bad_request",
              message: `Nonce has already been used`,
            },
            request.log,
          );
          throw badRequest(`Nonce "${nonce}" has already been used`);
        }
      }

      // Issue #441: Idempotency key support
      const idempotencyKey = request.headers["idempotency-key"] as string | undefined;
      if (idempotencyKey) {
        const existing = await getIdempotencyRecord(idempotencyKey, db);
        if (existing) {
          const payloadHash = crypto
            .createHash("sha256")
            .update(JSON.stringify(request.body))
            .digest("hex");
          if (existing.payload_hash !== payloadHash) {
            throw conflict(
              `Idempotency key "${idempotencyKey}" was used with a different payload`,
            );
          }
          return reply
            .status(existing.status_code as 200 | 400 | 401 | 403 | 404 | 409)
            .send(existing.response_body);
        }
      }

      let responseStatus: 200 | 400 | 401 | 403 | 404 | 409 = 200;
      let responseBody: unknown;

      let count: number;
      try {
        const result = await recordOracleSubmissionWithCount(
          {
            marketId,
            provider,
            outcome: String(outcome),
            bondAmount:
              bondAmount !== undefined
                ? bondAmount
                : config.SUBMITTER_BOND_XLM * 10_000_000,
            nonce,
            requestTimestamp: timestamp
              ? new Date(timestamp * 1000)
              : undefined,
            requestId: request.id,
          },
          db,
        );
        count = result.count;
      } catch (error: any) {
        // Handle duplicate market submission (SQLSTATE 23505)
        if (
          error.code === "23505" &&
          error.constraint === "uq_oracle_submissions_market_id"
        ) {
          logOracleSubmissionAttempt(
            {
              requestId: request.id,
              provider,
              marketId,
              outcome: "duplicate_market",
              message: `Market ${marketId} already has an oracle submission`,
            },
            request.log,
          );
          throw conflict(
            `Oracle submission for market ${marketId} already exists. Each market can only have one submission.`,
          );
        }
        // Re-throw other errors
        logOracleSubmissionAttempt(
          {
            requestId: request.id,
            provider,
            marketId,
            outcome: "internal_error",
            message: error.message || "Failed to record submission",
          },
          request.log,
        );
        throw error;
      }

      logOracleSubmissionAttempt(
        {
          requestId: request.id,
          provider,
          marketId,
          outcome: "accepted",
        },
        request.log,
      );

      const threshold = config.ORACLE_THRESHOLD;
      const submissionsNeeded = Math.max(
        0,
        threshold - count,
      );

      responseBody = { accepted: true, count, threshold, submissionsNeeded };
      responseStatus = 200;

      // Store idempotency record if key was provided
      if (idempotencyKey) {
        const payloadHash = crypto
          .createHash("sha256")
          .update(JSON.stringify(request.body))
          .digest("hex");
        await storeIdempotencyRecord(
          idempotencyKey,
          payloadHash,
          responseBody,
          responseStatus,
          db,
        );
      }

      // Periodic nonce cleanup (every 10th request)
      if (nonce !== undefined && Math.random() < 0.1) {
        cleanupExpiredNonces(config.ORACLE_NONCE_RETENTION_SEC, db).catch(
          (err) =>
            request.log.error({ error: err }, "Failed to cleanup expired nonces"),
        );
      }

      // Periodic idempotency key cleanup (every 20th request)
      if (idempotencyKey !== undefined && Math.random() < 0.05) {
        cleanupExpiredIdempotencyKeys(
          config.ORACLE_IDEMPOTENCY_RETENTION_SEC,
          db,
        ).catch((err) =>
          request.log.error({ error: err }, "Failed to cleanup expired idempotency keys"),
        );
      }

      return reply.status(responseStatus).send(responseBody);
    },
  );
};

/**
 * Legacy registration function for backward compatibility.
 * @deprecated Use oracleRoutes plugin registered through API router instead.
 */
export function registerOracleRoutes(
  server: FastifyInstance,
  pool: Pool | Queryable,
  dbOverride?: Queryable,
): void {
  // Validate that a database is available at registration time, not per-request.
  // This fails loudly at startup when the route is misconfigured.
  if (!pool && !dbOverride) {
    throw new Error(
      "Oracle routes require a database pool. Pass options.pool to buildServer or dbOverride to registerOracleRoutes.",
    );
  }

  server.post(
    "/api/oracle/submit",
    {
      config: {
        auth: "protected",
      },
      schema: {
        deprecated: true,
        summary: "[DEPRECATED] Use /api/v1/oracle/submit instead",
        description: "Legacy endpoint. Migrating to versioned API.",
        tags: ["oracle"],
        security: [{ oracleApiKey: [] }],
        body: {
          type: "object",
          required: ["marketId", "outcome", "signature", "provider"],
          properties: {
            marketId: { type: "number" },
            outcome: {
              description: "Binary market outcome. Canonical form YES/NO; yes/no, true/false, y/n, 1/0 accepted (case-insensitive) and normalised.",
              anyOf: [{ type: "string" }, { type: "boolean" }],
            },
            signature: { type: "string" },
            provider: { type: "string" },
            bondAmount: { anyOf: [{ type: "string" }, { type: "number" }] },
            nonce: { type: "string" },
            timestamp: { type: "number" },
          },
        },
        response: {
          200: {
            type: "object",
            required: ["accepted", "count", "threshold", "submissionsNeeded"],
            properties: {
              accepted: { type: "boolean" },
              count: {
                type: "number",
                description: "Current number of accepted submissions for this market including this one",
              },
              threshold: {
                type: "number",
                description: "Configured submission threshold needed for consensus",
              },
              submissionsNeeded: {
                type: "number",
                description: "Remaining submissions needed to meet or exceed threshold",
              },
            },
          },
          400: {
            type: "object",
            required: ["error"],
            properties: {
              error: {
                type: "object",
                required: ["code", "message"],
                properties: {
                  code: { type: "string" },
                  message: { type: "string" },
                  requestId: { type: "string" },
                },
              },
            },
          },
          401: {
            type: "object",
            required: ["error"],
            properties: {
              error: {
                type: "object",
                required: ["code", "message"],
                properties: {
                  code: { type: "string" },
                  message: { type: "string" },
                  requestId: { type: "string" },
                },
              },
            },
          },
          409: {
            type: "object",
            required: ["error"],
            properties: {
              error: {
                type: "object",
                required: ["code", "message"],
                properties: {
                  code: { type: "string" },
                  message: { type: "string" },
                  requestId: { type: "string" },
                  marketId: { type: "number" },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const db: Queryable = dbOverride ?? pool;
      const now = Date.now();
      request.log.warn(
        "DEPRECATED: /api/oracle/submit called. Use /api/v1/oracle/submit instead.",
      );

      recordOracleAuthAttempt();

      try {
        const authHeader =
          request.headers.authorization ||
          (request.headers["x-api-key"] as string | undefined);

        if (!authHeader) {
          throw tagged(unauthorized("Missing authorization header"), "missing_header");
        }

        const token = extractApiKeyToken(authHeader);
        const expectedApiKey = process.env.ORACLE_API_KEY;
        const isDevKey = process.env.NODE_ENV !== "production" && token === DEFAULT_DEV_API_KEY;
        const matchesConfigured = expectedApiKey && (token === expectedApiKey || compareSecretValues(token, expectedApiKey));

        if (!isDevKey && !matchesConfigured) {
          if (!expectedApiKey) {
            throw tagged(unauthorized("Oracle API key is not configured"), "not_configured");
          }
          throw tagged(unauthorized("Invalid API key"), "invalid_key");
        }
      } catch (error) {
        reportOracleAuthFailure(error, request);
        throw error;
      }

      const parsed = oracleSubmitBodySchema.safeParse(request.body);
      if (!parsed.success) {
        logOracleSubmissionAttempt(
          {
            requestId: request.id,
            provider: (request.body as any)?.provider || "unknown",
            marketId: (request.body as any)?.marketId || 0,
            outcome: "bad_request",
            message: "Invalid request body",
          },
          request.log,
        );
        return reply.status(400).send({
          error: {
            code: "BAD_REQUEST",
            message: "Invalid request body",
            issues: parsed.error.issues,
            requestId: request.id,
          },
        });
      }

      const { marketId, outcome, signature, provider, bondAmount, nonce, timestamp } = parsed.data;

      // Validate signature
      if (
        !verifyOracleSubmissionSignature(
          {
            marketId,
            outcome: String(outcome),
            provider,
            timestamp,
            nonce,
          },
          signature,
        )
      ) {
        throw unauthorized("Invalid signature for provider");
      }

      // Validate bond amount against configured minimum if provided
      if (bondAmount !== undefined) {
        const bondNumeric = Number(bondAmount);
        const minBondStroops = config.SUBMITTER_BOND_XLM * 10_000_000; // Convert XLM to stroops
        if (bondNumeric < minBondStroops) {
          throw badRequest(
            `Bond amount ${bondNumeric} stroops is below minimum ${minBondStroops} stroops (${config.SUBMITTER_BOND_XLM} XLM)`
          );
        }
      }

      // Replay protection: validate timestamp window
      if (timestamp !== undefined) {
        const timestampMs = timestamp * 1000;
        const windowMs = config.ORACLE_TIMESTAMP_WINDOW_SEC * 1000;

        if (Math.abs(now - timestampMs) > windowMs) {
          throw badRequest(
            `Timestamp outside acceptance window of ${config.ORACLE_TIMESTAMP_WINDOW_SEC}s`,
          );
        }
      }

      // Replay protection: check nonce uniqueness
      if (nonce !== undefined) {
        const nonceUsed = await hasNonceBeenUsed(nonce, db);
        if (nonceUsed) {
          throw badRequest(`Nonce "${nonce}" has already been used`);
        }
      }

      // Issue #441: Idempotency key support
      const idempotencyKey = request.headers["idempotency-key"] as string | undefined;
      if (idempotencyKey) {
        const existing = await getIdempotencyRecord(idempotencyKey, db);
        if (existing) {
          const payloadHash = crypto
            .createHash("sha256")
            .update(JSON.stringify(request.body))
            .digest("hex");
          if (existing.payload_hash !== payloadHash) {
            throw conflict(
              `Idempotency key "${idempotencyKey}" was used with a different payload`,
            );
          }
          return reply
            .status(existing.status_code as 200 | 400 | 401 | 409)
            .send(existing.response_body);
        }
      }

      let count: number;
      try {
        const result = await recordOracleSubmissionWithCount(
          {
            marketId,
            provider,
            outcome: String(outcome),
            bondAmount:
              bondAmount !== undefined
                ? bondAmount
                : config.SUBMITTER_BOND_XLM * 10_000_000,
            nonce,
            requestTimestamp: timestamp
              ? new Date(timestamp * 1000)
              : undefined,
            requestId: request.id,
          },
          db,
        );
        count = result.count;
      } catch (error: any) {
        if (
          error.code === "23505" &&
          error.constraint === "uq_oracle_submissions_market_id"
        ) {
          throw conflict(
            `Oracle submission for market ${marketId} already exists. Each market can only have one submission.`,
          );
        }
        throw error;
      }

      const threshold = config.ORACLE_THRESHOLD;
      const submissionsNeeded = Math.max(
        0,
        threshold - count,
      );

      const responseBody = { accepted: true, count, threshold, submissionsNeeded };

      if (idempotencyKey) {
        const payloadHash = crypto
          .createHash("sha256")
          .update(JSON.stringify(request.body))
          .digest("hex");
        await storeIdempotencyRecord(
          idempotencyKey,
          payloadHash,
          responseBody,
          200,
          db,
        );
      }

      if (nonce !== undefined && Math.random() < 0.1) {
        cleanupExpiredNonces(config.ORACLE_NONCE_RETENTION_SEC, db).catch(
          (err) =>
            request.log.error({ error: err }, "Failed to cleanup expired nonces"),
        );
      }

      return reply.status(200).send(responseBody);
    },
  );
}
