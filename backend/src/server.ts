
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { registerLeaderboardRoutes } from "./api/leaderboard.js";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import compress from "@fastify/compress";
import { registerApiRoutes } from "./api/index.js";
import { registerVersionedWithLegacyAlias } from "./api/versioning.js";
import { registerOpenApi } from "./api/openapi.js";
import { healthRoutes, markShuttingDown } from "./api/health.js";
import {
  DEFAULT_CORS_ORIGINS,
  parseCorsOrigins,
  validateCorsAllowlist,
  validateCorsOrigin,
} from "./lib/cors.js";
import { registerErrorHandler, registerNotFoundHandler } from "./lib/errors.js";
import {
  REQUEST_ID_HEADER,
  createLoggerOptions,
  genReqId,
  registerRequestLogging,
  resolveSlowRequestThresholdMs,
} from "./lib/log.js";
import { config } from "./config/index.js";
import { pingDb, withHealthTimeout } from "./db/health.js";
import { pingRedis } from "./db/redis.js";

import { createAdminRoutes } from "./api/admin.js";
import { createMaintenanceState } from "./lib/maintenance.js";
import { registerMaintenanceMiddleware } from "./middleware/maintenance.js";
import { createMarketsRoutes } from "./api/markets.js";
import { registerLiveMarketRoutes, broadcastMarketUpdate } from "./api/live.js";
import { registerStatsRoutes } from "./api/stats.js";
import { registerStatusRoutes } from "./api/status.js";
import { registerOracleRoutes } from "./api/oracle.js";
import { registerRateLimiter } from "./cache/rateLimiter.js";
import { registerCacheControlHook } from "./cache/cacheControl.js";
import { registerMetricsHook, registerMetricsEndpoint } from "./metrics.js";
import { registerCancellationHook } from "./lib/cancellation.js";
import { startWebhookDispatcher } from "./api/webhookDispatcher.js";
import { createCachedCheckpointReader } from "./db/checkpoint.js";

// Re-exported so `@/server` stays the entry point callers already import these
// from; they live in lib/cors.ts to keep config/index.ts out of an import cycle.
export {
  DEFAULT_CORS_ORIGINS,
  parseCorsOrigins,
  validateCorsAllowlist,
  validateCorsOrigin,
  broadcastMarketUpdate,
};

declare module "fastify" {
  interface FastifyInstance {
    /** Every route registered on this instance; see `registeredRoutes` in {@link buildServer}. */
    registeredRoutes: { method: string; url: string }[];
  }
}


/** Default global request body limit (16 KiB), matching the largest legitimate JSON request (issue #473). */
export const DEFAULT_BODY_LIMIT = 16 * 1024;

/**
 * Default connection timeout in milliseconds (10s) — issue #474.
 * Closes stalled or inactive sockets before request headers are sent.
 */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 10000;

/**
 * Default request timeout in milliseconds (30s) — issue #474.
 * Sets the maximum allowed time for receiving the complete HTTP request from a client.
 *
 * Dependency on database statement_timeout:
 * Server-side request timeouts cut off slow clients and trigger socket closure, which
 * fires `registerCancellationHook` and cancels queries via `queryWithCancel` (`pg_cancel_backend`).
 * This pairs directly with Postgres's `STATEMENT_TIMEOUT_MS` (db/pool.ts) to guarantee
 * that database connections are released and not held indefinitely by stalled clients.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

/**
 * Canonical specification of security headers enforced by helmet on all responses.
 * Locked down for a JSON API: nothing is rendered, so every content source is denied
 * and the API cannot be framed (issue #602).
 */
export const EXPECTED_SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none';base-uri 'none';form-action 'none';frame-ancestors 'none'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "cross-origin",
  "origin-agent-cluster": "?1",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=15552000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-dns-prefetch-control": "off",
  "x-download-options": "noopen",
  "x-frame-options": "SAMEORIGIN",
  "x-permitted-cross-domain-policies": "none",
  "x-xss-protection": "0",
} as const;

export type SecurityHeaderName = keyof typeof EXPECTED_SECURITY_HEADERS;


export interface ServerConfig {
  port: number;
  host: string;
  /** Browser origins allowed to call the API. See {@link parseCorsOrigins}. */
  corsOrigins?: string[];
}

export interface BuildServerOptions {
  corsOrigins?: string[];
  /**
   * Whether to allow credentials (cookies, ambient HTTP authorization).
   * Defaults to false: the API is bearer-token and API-key authenticated.
   * Enabling credentials alongside a permissive or wildcard origin entry will fail startup.
   */
  corsCredentials?: boolean;
  /** Overrides the logger config; tests pass a stream to capture output. */
  logger?: FastifyServerOptions["logger"];
  /** Required PostgreSQL connection pool (issue #471). */
  pool: Pool;
  /**
   * Optional read-replica pool. Tolerant read endpoints (markets, leaderboard,
   * stats) use this when provided; it falls back to `pool` when omitted, so
   * deployments without a replica are unchanged.
   */
  readPool?: Pool;
  /** Redis client for cache-aside reads. When omitted, routes hit the DB directly. */
  redis?: Redis;
  /** Global request body limit in bytes. Defaults to 16 KiB (issue #473). */
  bodyLimit?: number;
  /** Connection timeout in milliseconds. Defaults to 10s (issue #474). */
  connectionTimeout?: number;
  /** Request timeout in milliseconds. Defaults to 30s (issue #474). */
  requestTimeout?: number;
  /** Slow-request warning threshold in milliseconds. Defaults to 1000ms. */
  slowRequestThresholdMs?: number;
  /** Serve the OpenAPI spec at /api/docs. Defaults to `config.OPENAPI_PUBLIC` (#603). */
  exposeDocs?: boolean;
}

export interface GracefulShutdownOptions {
  signals?: NodeJS.Signals[];
  exitProcess?: boolean;
  shutdownDatabase?: boolean;
  shutdownDatabaseFn?: () => Promise<void>;
  /**
   * Upper bound, in ms, on how long shutdown waits for in-flight requests to
   * drain before forcing the HTTP server closed. Must be kept shorter than
   * the orchestrator's grace period (e.g. Kubernetes `terminationGracePeriodSeconds`)
   * or the orchestrator sends SIGKILL first and this timeout never gets to run.
   */
  drainTimeoutMs?: number;
}

/** Default drain timeout — comfortably inside a typical 30s orchestrator grace period. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;

export function buildServer(options: BuildServerOptions): FastifyInstance {
  const databasePool = options.pool;
  // Tolerant reads go to the replica when one is configured. `readPool` is a
  // lazy routing proxy (db/pool.ts): with no replica URL it resolves to the
  // primary, so passing it is safe in every environment.
  const readDatabasePool = options.readPool ?? databasePool;
  const redis = options.redis;
  const corsCredentials = options.corsCredentials ?? config.CORS_CREDENTIALS;
  const allowedOrigins =
    options.corsOrigins ?? parseCorsOrigins(process.env.CORS_ORIGINS, { credentials: corsCredentials });

  // Validate allowed origins against credentials and format rules at startup
  validateCorsAllowlist(allowedOrigins, { credentials: corsCredentials });

      const server = Fastify({
    logger: options.logger ?? createLoggerOptions(),
    genReqId,
    // Same request-id key the shared logger uses (issue #630).
    requestIdLogLabel: LOG_FIELDS.requestId,
    // The onResponse hook in registerRequestLogging is the single per-request
    // log line; Fastify's built-in pair would just duplicate it.
    disableRequestLogging: true,
    // Trust proxy headers **only** from known reverse proxies.  Using `true`
    // (the previous approach) makes Fastify honour X-Forwarded-For from any
    // peer — including the original client — which lets attackers spoof their
    // rate-limit IP or bypass address-based controls (#485).
    //
    // `TRUSTED_PROXIES` is a comma-separated list of CIDR ranges (e.g.
    // "10.0.0.0/8,172.16.0.0/12").  In test mode we fall back to `false`
    // so `server.inject()` clients aren't treated as proxied.
    bodyLimit: options.bodyLimit ?? config.BODY_LIMIT_BYTES,
    connectionTimeout: options.connectionTimeout ?? config.CONNECTION_TIMEOUT_MS,
    requestTimeout: options.requestTimeout ?? config.REQUEST_TIMEOUT_MS,
    trustProxy:
      process.env.NODE_ENV === "test"
        ? false
        : config.TRUSTED_PROXIES.length > 0
          ? config.TRUSTED_PROXIES
          : ["127.0.0.1/32", "::1/128"],
  });

  const readCachedCheckpoint = createCachedCheckpointReader(databasePool);
  const isDataEndpoint = (url: string): boolean =>
    /^\/api\/(?:v1\/)?(?:markets(?:\/|$)|leaderboard(?:\/|$)|profile(?:\/|$))/i.test(url);

  // Append freshness metadata to indexed-data responses. The reader is shared
  // for the server and caches the checkpoint for five seconds, so normal
  // request traffic does not issue a checkpoint query.
  server.addHook("onSend", async (request, reply, payload) => {
    if (!isDataEndpoint(request.url.split("?")[0]!)) return payload;
    try {
      const checkpoint = await readCachedCheckpoint();
      if (checkpoint.lastLedgerSeq !== null) {
        reply.header("X-Indexed-Ledger", String(checkpoint.lastLedgerSeq));
      }
      if (checkpoint.updatedAt !== null) {
        reply.header("X-Indexed-Ledger-Timestamp", checkpoint.updatedAt.toISOString());
      }
    } catch {
      // Freshness metadata is observational; a checkpoint read failure must not fail data responses.
    }
    return payload;
  });

  // Independent record of every route ever registered, regardless of where in
  // this function it happens — added before anything else so it can't miss a
  // route the way the OpenAPI spec generator's onRoute hook can if a plugin is
  // registered above it. Exists purely so tests can diff the spec against the
  // real route table (#476); not meant for runtime use.
  const registeredRoutes: { method: string; url: string }[] = [];
  server.addHook("onRoute", (opts) => {
    if (opts.url === "/metrics") return;
    const methods = Array.isArray(opts.method) ? opts.method : [opts.method];
    for (const method of methods) {
      if (method === "HEAD" || method === "OPTIONS") continue;
      registeredRoutes.push({ method, url: opts.url });
    }
  });
  server.decorate("registeredRoutes", registeredRoutes);

  registerRequestLogging(server, {
    slowRequestThresholdMs:
      options.slowRequestThresholdMs ?? resolveSlowRequestThresholdMs(),
  });
  registerMetricsHook(server);
  // The one route deliberately registered ahead of CORS and the not-found
  // handler: an unauthorized scrape must get the same 404 as an unknown path,
  // and the 404/405 handler would otherwise learn that /metrics exists and
  // answer 405. It still receives CORS headers — see the CORS comment below.
  registerMetricsEndpoint(server);
  // Exposes request.abortSignal, which read-only GET routes pass into
  // queryWithCancel (db/pool.ts) so a disconnecting client's query gets
  // cancelled at the Postgres level instead of running to completion (#475).
  registerCancellationHook(server);
  registerErrorHandler(server);

  // One error envelope for every failure, including unknown routes and methods.
  // Registered before anything adds a route: the 404/405 handler learns which
  // methods a path accepts from an onRoute hook, which only sees later routes.
  registerNotFoundHandler(server);

  // Security headers. Locked down for a JSON API: nothing is rendered, so every
  // content source is denied and the API cannot be framed.
  server.register(helmet, {
    global: true,
    contentSecurityPolicy: {
      // Without this, helmet merges in its defaults (script-src 'self',
      // style-src 'unsafe-inline', …) which default-src 'none' is meant to deny.
      useDefaults: false,
      directives: {
        "default-src": ["'none'"],
        "base-uri": ["'none'"],
        "form-action": ["'none'"],
        "frame-ancestors": ["'none'"],
      },
    },
    // Responses are meant to be read cross-origin; which origins may actually
    // read them is decided by the CORS allowlist below, not by CORP.
    crossOriginResourcePolicy: { policy: "cross-origin" },
    hsts: { maxAge: 15552000, includeSubDomains: true },
    referrerPolicy: { policy: "no-referrer" },
  });

  // Response compression - supports gzip and brotli (when available)
  // Should be registered after security headers but before CORS and routes
  server.register(compress, {
    global: true,
    threshold: 1024, // Don't compress responses smaller than 1KB
  });


  // CORS: allowlist only, never a reflected wildcard.
  //
  // Ordering (#470): register CORS ahead of every route (bar /metrics, above)
  // and of every hook that can reply early, such as the rate limiter below —
  // the same hazard the OpenAPI comment further down describes. Fastify runs
  // onRequest hooks in registration order, and a hook that sends its own reply
  // skips all hooks after it: with the limiter registered first, 429s reached
  // browsers with no CORS headers and their Retry-After was unreadable. (Routes
  // themselves pick up root hooks when the server becomes ready, so a route
  // above this line would still get CORS on Fastify 5 — keep the order anyway.)
  // Keep this registration at the root, never inside an encapsulated route
  // plugin: cors-routes.test.ts fails for any route or early reply that ends
  // up without CORS headers.
  // Security rationale (issue #472):
  // Credentials (cookies / HTTP auth headers) are disabled by default (`corsCredentials: false`).
  // The API is bearer-token and API-key authenticated via request headers, so cookies
  // and ambient credentials are not required. Disabling credentials eliminates the risk of
  // cross-origin credential theft and CSRF-style credential-leaking attacks.
  server.register(cors, {
    origin(origin, callback) {
      // No Origin header — curl, health checks, server-to-server. Not a browser
      // cross-origin request, so there is nothing for CORS to protect.
      if (origin === undefined) {
        callback(null, true);
        return;
      }
      // Disallowed origins get a normal response with no CORS headers, which is
      // what the browser needs to block the read. Erroring here would break
      // non-browser clients that happen to send an Origin.
      callback(null, allowedOrigins.includes(origin));
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-API-Key", REQUEST_ID_HEADER],
    exposedHeaders: [
      REQUEST_ID_HEADER,
      "X-RateLimit-Limit",
      "X-RateLimit-Remaining",
      "X-RateLimit-Reset",
      "X-Indexed-Ledger",
      "X-Indexed-Ledger-Timestamp",
      "Retry-After",
    ],
    credentials: corsCredentials,
    maxAge: 86400,
  });

  // Per-route rate limiting — runs before any route handler or downstream
  // middleware does real work. Registered after helmet and CORS so that a 429
  // still carries security and CORS headers; see the ordering note above.
  registerRateLimiter(server, undefined, undefined, databasePool);

  // Admin routes are enabled only with an explicit wallet allowlist and Redis.
  const adminWallets = (process.env.ADMIN_WALLETS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (adminWallets.length) {
    if (!redis) throw new Error("Redis is required when ADMIN_WALLETS is configured");
    const authDomain = process.env.ADMIN_AUTH_DOMAIN ?? "";
    const maintenanceState = createMaintenanceState(redis, "off");
    server.decorate("maintenanceState", maintenanceState);
    registerMaintenanceMiddleware(server, { state: maintenanceState, retryAfterSeconds: 120 });
    server.register(createAdminRoutes({ maintenanceState, redis, adminWallets, authDomain }));
  }

  // OpenAPI spec at /api/docs. Every route plugin below must be registered
  // after this: registerOpenApi's onRoute hook only sees routes registered
  // after it is attached, so anything registered above it silently disappears
  // from the generated spec (#476).
  // Exposure is a deliberate per-environment decision (#603): on outside
  // production, opt-in via OPENAPI_PUBLIC in production.
  registerOpenApi(server, { expose: options.exposeDocs ?? config.OPENAPI_PUBLIC });

  // Routes go in a plugin registered after registerOpenApi, not directly on the
  // root instance: plugins load in registration order, so this guarantees the
  // spec generator's onRoute hook is listening by the time the routes below are
  // added. Routes added directly would load first and be missing from the spec.
  server.register(async (routes) => {
    routes.get(
      "/healthz",
      {
        schema: {
          summary: "Liveness probe",
          tags: ["system"],
          response: {
            200: {
              type: "object",
              properties: { status: { type: "string" } },
              required: ["status"],
            },
          },
        },
      },
      async (_req, reply) => {
        reply.status(200).send({ status: "ok" });
      }
    );

    if (databasePool) {
      registerOracleRoutes(routes, databasePool);
    }

    // Public read routes (#1175): served under /api/v1, with the historical
    // unversioned /api paths kept as deprecated aliases that return identical
    // bodies plus Deprecation/Sunset/Link headers. See ./api/versioning.ts.
    registerVersionedWithLegacyAlias(routes, (scope, basePath) => {
      registerLeaderboardRoutes(scope, readDatabasePool, redis, basePath);
      registerStatsRoutes(scope, readDatabasePool, redis, basePath);
      createMarketsRoutes(scope, readDatabasePool, redis, basePath);
      registerLiveMarketRoutes(scope, readDatabasePool, redis, basePath);
    });
  });

  // Readiness probe: verifies DB and Redis are reachable.
  // maintenanceState is set via decorate() above (if Redis is available).
  server.register(healthRoutes);

  // Public status feed for an external status page. Unversioned alongside the
  // probes: it publishes operational signals, not the client API contract.
  registerStatusRoutes(server, databasePool, redis);

  // Feature routes, all of them under /api/v1. Health checks stay unversioned:
  // they are infrastructure, not part of the contract clients code against.
  server.decorate("pool", databasePool);
  if (process.env.NODE_ENV !== "test") {
    startWebhookDispatcher(server, databasePool);
  }
  registerApiRoutes(server);


  return server;
}


export function registerGracefulShutdown(
  server: FastifyInstance,
  options: GracefulShutdownOptions = {}
): void {
  const signals = options.signals ?? ["SIGTERM", "SIGINT"];
  const exitProcess = options.exitProcess ?? true;
  const shutdownDatabase = options.shutdownDatabase ?? true;
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  let isShuttingDown = false;

  // Tracked so a forced closure can log exactly what was still in flight,
  // rather than just "something was stuck".
  const inFlightRequestIds = new Set<string>();
  server.addHook("onRequest", async (request) => {
    inFlightRequestIds.add(request.id);
  });
  server.addHook("onResponse", async (request) => {
    inFlightRequestIds.delete(request.id);
  });
  server.addHook("onError", async (request) => {
    inFlightRequestIds.delete(request.id);
  });

  const shutdown = async (signal: NodeJS.Signals) => {
    if (isShuttingDown) {
      return;
    }

    isShuttingDown = true;
    // Flips readiness to "not ready" before anything else, so the load
    // balancer stops routing new traffic here while draining proceeds.
    markShuttingDown();
    server.log.info({ signal, drainTimeoutMs }, "Graceful shutdown started");

    let failure: unknown;
    let timedOut = false;

    const closePromise = server.close();
    const drainTimeout = new Promise<void>((resolve) => {
      setTimeout(() => {
        timedOut = true;
        resolve();
      }, drainTimeoutMs).unref();
    });

    try {
      await Promise.race([closePromise, drainTimeout]);
    } catch (error) {
      failure = error;
      server.log.error({ error, signal }, "Error closing HTTP server during shutdown");
    }

    if (timedOut) {
      server.log.error(
        {
          signal,
          drainTimeoutMs,
          outstandingRequestCount: inFlightRequestIds.size,
          outstandingRequestIds: [...inFlightRequestIds],
        },
        "Drain timeout elapsed with requests still in flight; forcing the server closed"
      );

      // Node 18.2+: drops every open socket immediately, letting the close()
      // call above finally settle instead of hanging past the deadline.
      const rawServer = server.server as unknown as { closeAllConnections?: () => void };
      rawServer.closeAllConnections?.();
      closePromise.catch(() => {});

      failure ??= new Error(`Shutdown drain timeout of ${drainTimeoutMs}ms exceeded`);
    }

    if (shutdownDatabase) {
      try {
        const shutdownFn = options.shutdownDatabaseFn ?? (await import("./db/pool.js")).shutdown;
        await shutdownFn();
      } catch (error) {
        failure ??= error;
        server.log.error({ error, signal }, "Error closing database pool during shutdown");
      }
    }

    if (failure) {
      server.log.error({ error: failure, signal }, "Graceful shutdown failed");
      if (exitProcess) {
        process.exit(1);
      }
    } else {
      server.log.info({ signal }, "Graceful shutdown complete");
      if (exitProcess) {
        process.exit(0);
      }
    }
  };

  for (const signal of signals) {
    process.once(signal, () => {
      void shutdown(signal);
    });
  }
}

/**
 * Startup check that each contract the API reports on still runs its pinned,
 * audited WASM (#610). Logs only: a mismatch is an error line, never a failed
 * start — see docs/DEPLOYMENT-GUIDE.md § "Contract WASM integrity".
 */
export async function verifyDeployedWasm(
  log: FastifyInstance["log"],
  settings: {
    contractIds?: string[];
    expectedHashes?: string;
    fetchWasm?: (contractId: string) => Promise<Uint8Array>;
  } = {},
): Promise<WasmCheckResult[]> {
  const contractIds =
    settings.contractIds ??
    [
      config.MARKET_CONTRACT_ID,
      config.TOKEN_CONTRACT_ID,
      config.REFERRAL_CONTRACT_ID,
      config.LEADERBOARD_CONTRACT_ID,
    ].filter((id): id is string => Boolean(id));
  const expected = parseExpectedWasmHashes(settings.expectedHashes ?? config.EXPECTED_WASM_HASHES);
  const rpcUrl = config.SOROBAN_RPC_URL;
  const fetchWasm =
    settings.fetchWasm ??
    (rpcUrl ? (id: string) => new rpc.Server(rpcUrl).getContractWasmByContractId(id) : undefined);
  if (contractIds.length === 0 || !fetchWasm) return [];
  const results = await verifyContractWasm({ contractIds, expected, fetchWasm });
  for (const result of results) {
    if (result.status === "match") log.info(result, "contract wasm hash verified");
    else if (result.status === "mismatch")
      log.error(
        { ...result, alert: "contract_wasm_mismatch", severity: "SEV1" },
        "CONTRACT WASM HASH MISMATCH: deployed code differs from the pinned audited build",
      );
    else if (result.status === "unpinned") log.warn(result, "contract wasm hash not pinned; set EXPECTED_WASM_HASHES");
    else log.warn(result, "contract wasm hash could not be verified");
  }
  return results;
}

export async function startServer(config: ServerConfig): Promise<FastifyInstance> {
  const { pool, readPool } = await import("./db/pool.js");
  const { getRedisClient } = await import("./db/redis.js");
  const redis = getRedisClient();
  const server = buildServer({ corsOrigins: config.corsOrigins, pool, readPool, redis });

  registerGracefulShutdown(server, {
    shutdownDatabase: true,
    shutdownDatabaseFn: async () => {
      // Close Redis first so in-flight cache writes are flushed, then the DB pool.
      const { closeRedis } = await import("./db/redis.js");
      await closeRedis();
      const { shutdown } = await import("./db/pool.js");
      await shutdown();
    },
  });

  await server.listen({ port: config.port, host: config.host });

  // Background, so a slow RPC node never delays serving (#610). Malformed
  // EXPECTED_WASM_HASHES is already rejected by config validation.
  verifyDeployedWasm(server.log).catch((error) =>
    server.log.warn({ error }, "contract wasm hash could not be verified"),
  );

  const [dbReady, redisReady] = await Promise.all([
    withHealthTimeout(pingDb()),
    withHealthTimeout(pingRedis()),
  ]);
  if (dbReady.ok && redisReady.ok) {
    void import("./startup.js").then(({ warmCriticalCache }) =>
      warmCriticalCache({ pool, redis, logger: server.log }),
    );
  } else {
    server.log.warn(
      { db: dbReady, redis: redisReady },
      "Critical cache warming skipped because readiness checks failed",
    );
  }

  return server;
}
