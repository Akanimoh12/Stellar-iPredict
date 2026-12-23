import crypto from "node:crypto";
import type { FastifyRequest } from "fastify";
import {
  unauthorized,
  forbidden,
  type HttpError,
} from "../lib/errors.js";
import {
  logOracleAuthFailure,
  logOracleAuthFailureSpike,
  type OracleAuthScheme,
} from "../lib/log.js";
import {
  recordOracleAuthFailure,
  type OracleAuthFailureReason,
} from "../lib/oracleAuthFailures.js";
import { config } from "../config/index.js";
import {
  credentialCanSubmitFor,
  credentialIdentity,
  resolveOracleCredential,
  type OracleCredential,
  DEFAULT_DEV_API_KEY,
  WILDCARD_PROVIDER,
} from "../config/oracleApiKeys.js";
/**
 * Authentication failure carrying its reason code (#576).
 *
 * The reason is attached to the thrown error rather than recorded at the throw
 * site so the pure credential helpers stay free of request state, while the
 * failure is still counted and logged exactly once â€” in the request handler,
 * which is the only layer that knows the client address.
 */
export type OracleAuthFailureCarrier = HttpError & {
  authFailureReason?: OracleAuthFailureReason;
};

export function tagged<T extends HttpError>(error: T, reason: OracleAuthFailureReason): T {
  return Object.assign(error, { authFailureReason: reason }) as T;
}

/**
 * Which header carried the credential, without capturing the credential.
 *
 * Recorded so a rejected request remains diagnosable â€” a provider that starts
 * sending a bare key where its integration used to send `Bearer` reads as a
 * wrong key until the scheme is visible.
 */
export function detectAuthScheme(headers: {
  authorization?: string;
  "x-api-key"?: string | string[];
}): OracleAuthScheme {
  const raw =
    headers.authorization ??
    (Array.isArray(headers["x-api-key"])
      ? headers["x-api-key"][0]
      : headers["x-api-key"]);
  if (!raw) return "none";
  const token = raw.trim();
  if (token.startsWith("Bearer ")) return "bearer";
  if (token.startsWith("API-Key ")) return "api-key";
  return "raw";
}

/**
 * Count and log an authentication failure, then return the assessment so the
 * caller can act on a spike.
 *
 * This is the single funnel every rejected oracle request passes through. It
 * reads the reason off the tagged error, records the failure by reason and by
 * source, and emits exactly one audit line â€” plus one spike line when this
 * failure is the one that crosses the baseline. It never receives, derives, or
 * logs the attempted key: the request is already reduced to its source address,
 * scheme, and reason by the time it gets here.
 *
 * Returns `null` when `error` is not an authentication failure, so a caller can
 * safely pass any thrown value.
 */
export function reportOracleAuthFailure(
  error: unknown,
  request: FastifyRequest,
  extra: { provider?: string } = {},
): ReturnType<typeof recordOracleAuthFailure> | null {
  const reason = (error as OracleAuthFailureCarrier).authFailureReason;
  if (!reason) return null;

  const source = request.ip;
  const scheme = detectAuthScheme(request.headers);
  const assessment = recordOracleAuthFailure({ reason, source });

  logOracleAuthFailure(
    {
      requestId: request.id,
      reason,
      source,
      scheme,
      ...(extra.provider !== undefined && { provider: extra.provider }),
      message: error instanceof Error ? error.message : undefined,
    },
    request.log,
  );

  if (assessment.shouldAlert) {
    logOracleAuthFailureSpike(
      {
        requestId: request.id,
        level: assessment.level === "critical" ? "critical" : "warning",
        pattern: assessment.pattern,
        windowFailures: assessment.windowFailures,
        distinctSources: assessment.distinctSources,
        ...(assessment.topSource !== undefined && {
          topSource: assessment.topSource,
        }),
        byReason: assessment.byReason,
      },
      request.log,
    );
  }

  return assessment;
}

export function compareSecretValues(
  candidate: string | undefined,
  expected: string,
): boolean {
  if (candidate === undefined) {
    return false;
  }

  const candidateHash = crypto
    .createHash("sha256")
    .update(Buffer.from(candidate, "utf8"))
    .digest();
  const expectedHash = crypto
    .createHash("sha256")
    .update(Buffer.from(expected, "utf8"))
    .digest();

  return crypto.timingSafeEqual(candidateHash, expectedHash);
}

/**
 * Strip the scheme from an `Authorization` / `x-api-key` value.
 *
 * `x-api-key` carries a bare key; `Authorization` may use either scheme this
 * API has historically accepted.
 */
export function extractApiKeyToken(headerValue: string): string {
  const token = headerValue.trim();
  if (token.startsWith("Bearer ")) {
    return token.slice(7).trim();
  }
  if (token.startsWith("API-Key ")) {
    return token.slice(8).trim();
  }
  return token;
}

/**
 * Authenticate a request against the per-provider credential set (#429).
 *
 * Returns the credential the presented key resolves to. The caller must then
 * check that the body's `provider` matches it â€” see
 * `assertCredentialMayActFor`. Authentication and identity binding are
 * deliberately two steps: the body cannot be parsed until after the key is
 * accepted, and a valid key naming someone else's provider is a different
 * failure (403) from an unrecognised key (401).
 */
export function authenticateOracleRequest(
  headers: {
    authorization?: string;
    "x-api-key"?: string | string[];
  },
  credentials: readonly OracleCredential[] = config.oracleApiKeys,
  now: Date = new Date(),
): OracleCredential {
  const rawHeader =
    headers.authorization ??
    (Array.isArray(headers["x-api-key"])
      ? headers["x-api-key"][0]
      : headers["x-api-key"]);

  if (!rawHeader) {
    throw tagged(unauthorized("Missing authorization header"), "missing_header");
  }

  const token = extractApiKeyToken(rawHeader);

  const credential = resolveOracleCredential(
    token,
    credentials,
    now,
  );

  if (credential) {
    return credential;
  }

  if (
    process.env.NODE_ENV !== "production" &&
    process.env.ORACLE_API_KEY &&
    compareSecretValues(token, process.env.ORACLE_API_KEY)
  ) {
    return {
      provider: WILDCARD_PROVIDER,
      keyHash: Buffer.alloc(0),
      hashed: false,
    };
  }

  // Deliberately identical to the pre-existing message and status: an
  // unrecognised key learns nothing about which providers are configured.
  throw tagged(unauthorized("Invalid API key"), "invalid_key");
}

/**
 * Reject a submission whose body names a provider the key is not bound to.
 *
 * This is the half that matters. Without it a provider's key still
 * authenticates every submission, so a single compromised or careless key can
 * post an outcome attributed to any other provider â€” which, for an oracle
 * feeding market resolution, is the whole attack.
 *
 * 403 rather than 401: the caller is authenticated, just not authorised for
 * this identity, and retrying with the same key will never help.
 */
export function assertCredentialMayActFor(
  credential: OracleCredential,
  provider: string,
): void {
  if (!credentialCanSubmitFor(credential, provider)) {
    throw tagged(
      forbidden(
        `API key is bound to provider "${credentialIdentity(credential)}" and cannot submit on behalf of "${provider}"`,
      ),
      "provider_mismatch",
    );
  }
}
