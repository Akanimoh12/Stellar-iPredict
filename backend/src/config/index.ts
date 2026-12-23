import { z } from "zod";
import { ConfigError, parseExpectedWasmHashes } from "@ipredict/shared";
import { parseCorsOrigins } from "../lib/cors.js";
import {
  OracleApiKeyConfigError,
  parseOracleApiKeys,
  type OracleCredential,
} from "./oracleApiKeys.js";

// Blank `KEY=` lines from .env.example read as unset, not as invalid values.
const blankAsUnset = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

const optionalBool = blankAsUnset(z.enum(["true", "false"])).transform((v) =>
  v === undefined ? undefined : v === "true",
);

export const envSchema = z.object({
  DATABASE_URL: z
    .string({ message: "DATABASE_URL is required" })
    .min(1, "DATABASE_URL is required"),
  DATABASE_READ_URL: blankAsUnset(z.string()),
  READ_DATABASE_URL: blankAsUnset(z.string()),
  DATABASE_REPLICA_URL: blankAsUnset(z.string()),
  HOST: z.string().optional().default("0.0.0.0"),
  PORT: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 4000))
    .pipe(z.number().int().positive()),
  DB_POOL_SIZE: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 10))
    .pipe(z.number().int().positive()),
  DB_IDLE_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 30000))
    .pipe(z.number().int().nonnegative()),
  DB_CONNECTION_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 5000))
    .pipe(z.number().int().nonnegative()),
  DB_READ_POOL_SIZE: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 10))
    .pipe(z.number().int().positive()),
  DB_SLOW_QUERY_THRESHOLD_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 200))
    .pipe(z.number().int().nonnegative()),
  DB_STATEMENT_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 30000))
    .pipe(z.number().int().positive()),
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 60000))
    .pipe(z.number().int().positive()),
  READ_AFTER_WRITE_WINDOW_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 2000))
    .pipe(z.number().int().nonnegative()),
  READ_AFTER_WRITE_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 2000))
    .pipe(z.number().int().nonnegative()),
  REPLICA_MAX_LAG_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 5000))
    .pipe(z.number().int().nonnegative()),
  REPLICA_LAG_THRESHOLD_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 5000))
    .pipe(z.number().int().nonnegative()),
  REPLICA_LAG_POLL_INTERVAL_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 15000))
    .pipe(z.number().int().positive()),
  REPLICA_FAILURE_COOLDOWN_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 5000))
    .pipe(z.number().int().positive()),
  RESOLUTION_GRACE_SECONDS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 7200))
    .pipe(z.number().int().positive()),
  RESOLUTION_STALLED_SECONDS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 7200))
    .pipe(z.number().int().positive()),
  UNMAPPABLE_SWEEP_WINDOW_SECONDS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 2592000))
    .pipe(z.number().int().positive()),
  UNMAPPABLE_SWEEP_LIMIT: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 100))
    .pipe(z.number().int().positive()),
  METRICS_TOKEN: blankAsUnset(z.string().min(1)),
  RATE_LIMIT_DEFAULT: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 30))
    .pipe(z.number().int().positive()),
  RATE_LIMIT_WINDOW_SECONDS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 60))
    .pipe(z.number().int().positive()),
  SECRETS_BACKEND: z.enum(["env", "env-file", "vault"]).optional().default("env"),
  SECRETS_ENV_FILE: z.string().optional().default(".env"),
  SECRETS_ENV_FILE_REQUIRED: optionalBool.default(false),
  NETWORK_PASSPHRASE: z.string().optional(),
  LOG_LEVEL: z
    .enum(["debug", "info", "warn", "error"])
    .optional()
    .default("info"),
  // Comma-separated browser origins allowed to call the API.
  CORS_ORIGINS: z
    .string()
    .optional()
    .superRefine((v, ctx) => {
      try {
        parseCorsOrigins(v);
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "Invalid CORS_ORIGINS",
        });
      }
    })
    .transform((v) => {
      try {
        return parseCorsOrigins(v);
      } catch {
        return [];
      }
    }),
  CORS_CREDENTIALS: optionalBool.default(false),
  REDIS_URL: z.string().optional().default("redis://localhost:6379"),
  SOROBAN_RPC_URL: z.string().url().optional(),
  INDEXER_LAG_THRESHOLD_LEDGERS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 100))
    .pipe(z.number().int().nonnegative()),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .optional()
    .default("development"),
  // Serve the OpenAPI spec at /api/docs (#603). Unset means on in development
  // and test, off in production — production exposure must be opted into.
  OPENAPI_PUBLIC: optionalBool,
  // Contract integrity (#610). EXPECTED_WASM_HASHES is `contractId=sha256hex`
  // pairs, comma-separated; checked against SOROBAN_RPC_URL at startup.
  SOROBAN_RPC_URL: blankAsUnset(z.string().url()),
  MARKET_CONTRACT_ID: blankAsUnset(z.string().min(1)),
  TOKEN_CONTRACT_ID: blankAsUnset(z.string().min(1)),
  REFERRAL_CONTRACT_ID: blankAsUnset(z.string().min(1)),
  LEADERBOARD_CONTRACT_ID: blankAsUnset(z.string().min(1)),
  EXPECTED_WASM_HASHES: blankAsUnset(z.string()).superRefine((v, ctx) => {
      try {
        parseExpectedWasmHashes(v);
      } catch (error) {
        ctx.addIssue({ code: "custom", message: (error as Error).message });
      }
    }),
  // Request timeouts (issue #474)
  REQUEST_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 30000))
    .pipe(z.number().int().positive()),
  CONNECTION_TIMEOUT_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 10000))
    .pipe(z.number().int().positive()),
  SLOW_REQUEST_THRESHOLD_MS: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 1000))
    .pipe(z.number().int().nonnegative()),
  // Request body size limit (issue #473)
  BODY_LIMIT_BYTES: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 16384))
    .pipe(z.number().int().positive()),
  // Oracle replay protection configuration
  ORACLE_TIMESTAMP_WINDOW_SEC: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 300))
    .pipe(z.number().int().positive()),
  ORACLE_NONCE_RETENTION_SEC: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 600))
    .pipe(z.number().int().positive()),
  ORACLE_API_KEY: z
    .string({ message: "ORACLE_API_KEY is required" })
    .min(1, "ORACLE_API_KEY is required"),
  ORACLE_API_KEYS: z.string().optional(),
  // Minimum bond required for oracle submissions (in XLM)
  SUBMITTER_BOND_XLM: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 100))
    .pipe(z.number().positive()),
  ORACLE_THRESHOLD: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 3))
    .pipe(z.number().int().positive()),
  ORACLE_IDEMPOTENCY_RETENTION_SEC: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 86400))
    .pipe(z.number().int().positive()),
  // Oracle authentication-failure spike detection (issue #576). The baseline
  // is `MIN_COUNT` failures within `WINDOW_SEC`; failures spread across
  // `DISTINCT_SOURCES` or more client origins read as distributed guessing
  // rather than one misconfigured provider. `COOLDOWN_SEC` bounds how often a
  // sustained spike re-alerts.
  ORACLE_AUTH_FAILURE_WINDOW_SEC: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 300))
    .pipe(z.number().int().positive()),
  ORACLE_AUTH_FAILURE_MIN_COUNT: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 10))
    .pipe(z.number().int().positive()),
  ORACLE_AUTH_FAILURE_DISTINCT_SOURCES: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 5))
    .pipe(z.number().int().positive()),
  ORACLE_AUTH_FAILURE_COOLDOWN_SEC: z
    .string()
    .optional()
    .transform((v) => (v !== undefined ? Number(v) : 300))
    .pipe(z.number().int().positive()),
  // Comma-separated list of API keys that qualify for the authenticated
  // rate-limit tier.  Used by the rate-limiter to verify that a Bearer or
  // X-API-Key credential is genuine before elevating the caller (#485).
  API_KEYS: z
    .string()
    .optional()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k.length > 0),
    ),
  // Comma-separated CIDR ranges of trusted reverse proxies.  When set,
  // Fastify's `trustProxy` is configured with this list so that
  // X-Forwarded-For is only honoured when the immediate peer is a known
  // proxy — preventing clients from spoofing their address (#485).
  // When empty (and NODE_ENV !== "test"), defaults to loopback ranges.
  TRUSTED_PROXIES: z
    .string()
    .optional()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((c) => c.trim())
        .filter((c) => c.length > 0),
    ),
});

type EnvConfig = z.infer<typeof envSchema>;

export interface Config extends Omit<EnvConfig, "OPENAPI_PUBLIC"> {
  OPENAPI_PUBLIC: boolean;
  oracleApiKeys: OracleCredential[];
}

let cached: Config | null = null;
let cachedError: Error | null = null;

/**
 * Validates the environment and returns the parsed configuration.
 *
 * The config is validated lazily on first access so importing this module (or
 * anything that transitively imports it — e.g. `db/pool.ts`) does not throw or
 * exit the process when `DATABASE_URL` is unset. The error only surfaces when a
 * value is actually consumed, which keeps unit tests that never touch the
 * database from crashing on import.
 */
export function loadConfig(): Config {
  if (cached) return cached;
  if (cachedError) throw cachedError;

  const envToParse = {
    ...process.env,
    ...(process.env.ORACLE_API_KEYS && !process.env.ORACLE_API_KEY
      ? { ORACLE_API_KEY: "per-provider-keys" }
      : {}),
    ...(process.env.NODE_ENV !== "production" && !process.env.ORACLE_API_KEY && !process.env.ORACLE_API_KEYS
      ? { ORACLE_API_KEY: "dev-oracle-key" }
      : {}),
  };

  const result = envSchema.safeParse(envToParse);
  if (!result.success) {
    cachedError = new ConfigError("ipredict-backend", result.error.issues);
    throw cachedError;
  }

  let oracleApiKeys: OracleCredential[];
  try {
    oracleApiKeys = parseOracleApiKeys({
      raw: result.data.ORACLE_API_KEYS,
      legacyRaw:
        result.data.ORACLE_API_KEY === "per-provider-keys"
          ? undefined
          : result.data.ORACLE_API_KEY,
      nodeEnv: result.data.NODE_ENV,
      warn: (message) =>
        process.stderr.write(`[ipredict-backend] ${message}\n`),
    });
  } catch (error) {
    // Throw, never exit: the entrypoint reports the failure (issue #631).
    if (error instanceof OracleApiKeyConfigError) {
      cachedError = new ConfigError("ipredict-backend", [
        { path: [], message: error.message },
      ]);
      throw cachedError;
    }
    throw error;
  }

  cached = {
    ...result.data,
    OPENAPI_PUBLIC: result.data.OPENAPI_PUBLIC ?? result.data.NODE_ENV !== "production",
    oracleApiKeys,
  };
  return cached;
}

// Lazily-evaluated proxy so `import { config }` call sites keep working
// unchanged while validation is deferred to first property access.
export const config: Config = new Proxy({} as Config, {
  get(_target, prop) {
    return Reflect.get(loadConfig(), prop);
  },
});
