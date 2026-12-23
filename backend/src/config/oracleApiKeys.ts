import crypto from "node:crypto";

/**
 * Per-provider oracle API credentials with zero-downtime rotation (issues #429, #878).
 *
 * `.env.example` has always advertised `ORACLE_API_KEYS` as a list, but the
 * handler read the singular `ORACLE_API_KEY` and compared it against one
 * value. Every provider therefore shared one credential: it could not be
 * rotated for one provider without breaking all of them, a compromised key
 * could submit as anybody, and a log line could not say which key made a
 * submission.
 *
 * A credential here is a key *bound to a provider identity*. That binding is
 * the security-relevant half: authenticating a request and then letting its
 * body name any provider gains almost nothing over the shared key, because the
 * attacker's goal is to submit an outcome attributed to someone else.
 *
 * ## Format
 *
 * `ORACLE_API_KEYS` accepts either a comma-separated list of
 * `<provider>:<credential>[@<ISO-8601-expiry>]` entries or a JSON array of
 * `{ provider, key, expiresAt? }` objects:
 *
 * ```
 * ORACLE_API_KEYS=GABC…XYZ:sha256$9f86d0…@2026-06-01T00:00:00Z,GABC…XYZ:sha256$2c26b4…
 * ```
 *
 * ```json
 * [
 *   { "provider": "GABC…XYZ", "key": "sha256$9f86d0…", "expiresAt": "2026-06-01T00:00:00Z" },
 *   { "provider": "GABC…XYZ", "key": "sha256$2c26b4…" }
 * ]
 * ```
 *
 * `<provider>` is the provider's Stellar public key — the same value the
 * request body carries and the same one the submission signature is verified
 * against. Only the first `:` separates the two halves, so a raw credential
 * may contain colons.
 *
 * `<credential>` is either:
 *
 *   * `sha256$<64 lowercase hex>` — the SHA-256 of the API key. Preferred, and
 *     what the deployment docs tell operators to generate: the environment
 *     then holds a verifier rather than the secret itself, so a leaked config
 *     dump, process listing or crash report does not hand over working keys.
 *   * a raw key — accepted so a developer can run the stack without hashing
 *     anything first, and rejected outright in production (see
 *     `parseOracleApiKeys`).
 *
 * ## Zero-downtime rotation (#878)
 *
 * A provider may have multiple distinct keys configured simultaneously so an
 * operator can add a new key, attach an expiry timestamp to the outgoing key,
 * let the provider switch over, and later prune the expired entry without
 * interrupting traffic. Expired keys are rejected at authentication time
 * (`now >= expiresAt`), while two *different* providers are still forbidden
 * from sharing the same key.
 */

/** Prefix marking a hashed credential. `$` rather than `:` so the provider split stays unambiguous. */
const SHA256_PREFIX = "sha256$";

/**
 * Identity used by the development fallback credential.
 *
 * It authenticates but binds to no particular provider, which is precisely the
 * property this issue removes from production. It exists so the local stack
 * and the existing test-suite fixtures work without a configured key, and
 * `parseOracleApiKeys` refuses to produce it when `NODE_ENV=production`.
 */
export const WILDCARD_PROVIDER = "*";

/** The key the development fallback accepts. Never reachable in production. */
export const DEFAULT_DEV_API_KEY = "test-oracle-api-key";

export interface OracleCredential {
  /** Provider identity this key authenticates as, or `*` for the dev fallback. */
  provider: string;
  /** SHA-256 of the API key, as raw bytes. Raw keys are hashed at parse time. */
  keyHash: Buffer;
  /** Whether the configured value was already hashed. Reported at startup, never logged per-request. */
  hashed: boolean;
  /**
   * Optional UTC expiration timestamp (#878). When set, `resolveOracleCredential`
   * rejects the credential once `now >= expiresAt`. Omit for a non-expiring key.
   */
  expiresAt?: Date;
}

export class OracleApiKeyConfigError extends Error {
  constructor(message: string) {
    super(`ORACLE_API_KEYS: ${message}`);
    this.name = "OracleApiKeyConfigError";
  }
}

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(Buffer.from(value, "utf8")).digest();
}

const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * Strict ISO-8601 date (`YYYY-MM-DD`) or date-time with explicit UTC offset
 * (`Z` or `±HH:MM`). Requiring an explicit offset on datetimes avoids ambient
 * server-timezone ambiguity during key rotation cutovers.
 */
const ISO_8601_EXPIRY =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2}))$/;
const ISO_8601_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function parseExpiry(rawExpiry: string, entryLabel: string): Date {
  const value = rawExpiry.trim();
  const dateOnlyMatch = ISO_8601_DATE_ONLY.exec(value);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    if (!isValidCalendarDate(year, month, day)) {
      throw new OracleApiKeyConfigError(
        `${entryLabel} has an invalid expiry date "${rawExpiry}"`,
      );
    }
    return new Date(`${value}T00:00:00.000Z`);
  }

  const dateTimeMatch = ISO_8601_EXPIRY.exec(value);
  if (!dateTimeMatch) {
    throw new OracleApiKeyConfigError(
      `${entryLabel} has a malformed expiry timestamp "${rawExpiry}"; expected ISO-8601 (e.g. 2026-12-31T23:59:59Z)`,
    );
  }

  const year = Number(dateTimeMatch[1]);
  const month = Number(dateTimeMatch[2]);
  const day = Number(dateTimeMatch[3]);
  const hour = Number(dateTimeMatch[4]);
  const minute = Number(dateTimeMatch[5]);
  const second = Number(dateTimeMatch[6]);

  if (
    !isValidCalendarDate(year, month, day) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new OracleApiKeyConfigError(
      `${entryLabel} has an invalid expiry timestamp "${rawExpiry}"`,
    );
  }

  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new OracleApiKeyConfigError(
      `${entryLabel} has an invalid expiry timestamp "${rawExpiry}"`,
    );
  }

  return parsed;
}

function buildCredential(
  provider: string,
  credential: string,
  expiresAt: Date | undefined,
  index: number,
  allowRawKeys: boolean,
): OracleCredential {
  if (!provider) {
    throw new OracleApiKeyConfigError(`entry ${index + 1} has an empty provider`);
  }
  if (provider === WILDCARD_PROVIDER) {
    // A configured wildcard would silently reinstate the shared-key behaviour
    // this issue exists to remove.
    throw new OracleApiKeyConfigError(
      `entry ${index + 1} uses "${WILDCARD_PROVIDER}" as a provider; every key must name the provider it authenticates`,
    );
  }
  if (!credential) {
    throw new OracleApiKeyConfigError(
      `entry ${index + 1} (provider "${provider}") has an empty credential`,
    );
  }

  if (credential.startsWith(SHA256_PREFIX)) {
    const hex = credential.slice(SHA256_PREFIX.length).toLowerCase();
    if (!HEX_64.test(hex)) {
      throw new OracleApiKeyConfigError(
        `entry ${index + 1} (provider "${provider}") has a malformed ${SHA256_PREFIX} digest; expected 64 hex characters`,
      );
    }
    return {
      provider,
      keyHash: Buffer.from(hex, "hex"),
      hashed: true,
      ...(expiresAt !== undefined && { expiresAt }),
    };
  }

  if (!allowRawKeys) {
    throw new OracleApiKeyConfigError(
      `entry ${index + 1} (provider "${provider}") stores a raw key; production requires ${SHA256_PREFIX}<digest>`,
    );
  }

  return {
    provider,
    keyHash: sha256(credential),
    hashed: false,
    ...(expiresAt !== undefined && { expiresAt }),
  };
}

/**
 * Parse one `<provider>:<credential>[@<ISO-8601-expiry>]` entry.
 *
 * @param allowRawKeys when false, a non-hashed credential is a configuration
 * error rather than a warning — see `parseOracleApiKeys`.
 */
function parseEntry(entry: string, index: number, allowRawKeys: boolean): OracleCredential {
  const separator = entry.indexOf(":");
  if (separator === -1) {
    throw new OracleApiKeyConfigError(
      `entry ${index + 1} is not in "<provider>:<credential>" form`,
    );
  }

  const provider = entry.slice(0, separator).trim();
  const rawCredentialPart = entry.slice(separator + 1).trim();

  if (!provider) {
    throw new OracleApiKeyConfigError(`entry ${index + 1} has an empty provider`);
  }

  const entryLabel = `entry ${index + 1} (provider "${provider}")`;

  let credential = rawCredentialPart;
  let expiresAt: Date | undefined;

  const atIndex = rawCredentialPart.lastIndexOf("@");
  if (atIndex !== -1) {
    credential = rawCredentialPart.slice(0, atIndex).trim();
    const rawExpiry = rawCredentialPart.slice(atIndex + 1).trim();
    if (!rawExpiry) {
      throw new OracleApiKeyConfigError(`${entryLabel} has an empty expiry timestamp after "@"`);
    }
    expiresAt = parseExpiry(rawExpiry, entryLabel);
  }

  return buildCredential(provider, credential, expiresAt, index, allowRawKeys);
}

/**
 * Parse a JSON array of `{ provider, key, expiresAt? }` credential entries.
 */
function parseJsonEntries(raw: string, allowRawKeys: boolean): OracleCredential[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new OracleApiKeyConfigError(`malformed JSON array: ${detail}`);
  }

  if (!Array.isArray(parsed)) {
    throw new OracleApiKeyConfigError("JSON configuration must be an array of credential objects");
  }
  if (parsed.length === 0) {
    throw new OracleApiKeyConfigError("contains no entries");
  }

  return parsed.map((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new OracleApiKeyConfigError(
        `entry ${index + 1} must be an object with "provider" and "key" fields`,
      );
    }

    const record = item as Record<string, unknown>;
    if (typeof record.provider !== "string") {
      throw new OracleApiKeyConfigError(`entry ${index + 1} is missing a string "provider" field`);
    }
    if (typeof record.key !== "string") {
      throw new OracleApiKeyConfigError(
        `entry ${index + 1} (provider "${record.provider.trim()}") is missing a string "key" field`,
      );
    }

    const provider = record.provider.trim();
    const key = record.key.trim();
    const entryLabel = `entry ${index + 1} (provider "${provider}")`;

    let expiresAt: Date | undefined;
    if (record.expiresAt !== undefined && record.expiresAt !== null) {
      if (typeof record.expiresAt !== "string" || !record.expiresAt.trim()) {
        throw new OracleApiKeyConfigError(
          `${entryLabel} has a non-string or empty "expiresAt" field`,
        );
      }
      expiresAt = parseExpiry(record.expiresAt, entryLabel);
    }

    return buildCredential(provider, key, expiresAt, index, allowRawKeys);
  });
}

export interface ParseOracleApiKeysOptions {
  /** Value of `ORACLE_API_KEYS`. */
  raw?: string;
  /** Value of the legacy singular `ORACLE_API_KEY`, if set. */
  legacyRaw?: string;
  /** `NODE_ENV`; production tightens every rule below. */
  nodeEnv?: string;
  /** Startup diagnostics. Called with messages that contain no secret material. */
  warn?: (message: string) => void;
  /** Reference clock used for startup expiry diagnostics. Defaults to `new Date()`. */
  now?: Date;
}

/**
 * Build the credential set from the environment.
 *
 * Production is strict on purpose — each of these silently degraded to the
 * shared-key behaviour before:
 *
 *   * no credentials configured → error, rather than falling back to a
 *     well-known development key that is published in this file;
 *   * a raw (unhashed) key → error, so the environment holds verifiers only;
 *   * the legacy singular `ORACLE_API_KEY` → error naming the replacement,
 *     rather than 401-ing every provider at runtime and leaving an operator to
 *     work out why from access logs.
 *
 * Outside production the same conditions are warnings, and an unconfigured
 * environment yields the wildcard development credential.
 *
 * A provider may list multiple distinct keys (e.g. an outgoing key with an
 * `expiresAt` timestamp alongside a newly issued key) to rotate credentials
 * without downtime (#878). Already-expired entries emit a startup warning
 * rather than failing boot so an overdue cleanup never causes an outage on
 * restart.
 */
export function parseOracleApiKeys(
  options: ParseOracleApiKeysOptions = {},
): OracleCredential[] {
  const { raw, legacyRaw, nodeEnv, warn = () => {}, now = new Date() } = options;
  const isProduction = nodeEnv === "production";

  const trimmed = raw?.trim() ?? "";

  if (!trimmed) {
    if (legacyRaw?.trim()) {
      const message =
        "ORACLE_API_KEY (singular) is no longer supported; it authenticated every provider with one shared key. " +
        'Use ORACLE_API_KEYS="<provider>:sha256$<digest>,…" so each key names the provider it may submit for.';
      if (isProduction) {
        throw new OracleApiKeyConfigError(message);
      }
      warn(message);
    }

    if (isProduction) {
      throw new OracleApiKeyConfigError(
        'no credentials configured; set ORACLE_API_KEYS="<provider>:sha256$<digest>,…"',
      );
    }

    warn(
      "ORACLE_API_KEYS is unset; using the development fallback key, which may submit as any provider. " +
        "Never deploy this configuration — production refuses to start without real credentials.",
    );
    return [
      {
        provider: WILDCARD_PROVIDER,
        keyHash: sha256(DEFAULT_DEV_API_KEY),
        hashed: false,
      },
    ];
  }

  let credentials: OracleCredential[];
  if (trimmed.startsWith("[")) {
    credentials = parseJsonEntries(trimmed, !isProduction);
  } else {
    const entries = trimmed
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    if (entries.length === 0) {
      throw new OracleApiKeyConfigError("contains no entries");
    }

    credentials = entries.map((entry, index) =>
      parseEntry(entry, index, !isProduction),
    );
  }

  const hashOwners = new Map<string, string>();
  const providerCounts = new Map<string, { total: number; active: number }>();

  for (const credential of credentials) {
    // Two providers sharing a key is the exact problem #429 removed: revoking
    // it would cut off both, and a submission could not be attributed.
    // The same provider listing the exact same key twice is also a config bug.
    const fingerprint = credential.keyHash.toString("hex");
    const existingOwner = hashOwners.get(fingerprint);
    if (existingOwner !== undefined) {
      if (existingOwner === credential.provider) {
        throw new OracleApiKeyConfigError(
          `duplicate key configured for provider "${credential.provider}"`,
        );
      }
      throw new OracleApiKeyConfigError(
        `the key for provider "${credential.provider}" is already in use by another provider; keys must be unique per provider`,
      );
    }
    hashOwners.set(fingerprint, credential.provider);

    const expired = isCredentialExpired(credential, now);
    const stats = providerCounts.get(credential.provider) ?? { total: 0, active: 0 };
    stats.total += 1;
    if (!expired) {
      stats.active += 1;
    }
    providerCounts.set(credential.provider, stats);

    if (expired && credential.expiresAt) {
      warn(
        `provider "${credential.provider}" has an expired oracle credential (expired at ${credential.expiresAt.toISOString()}); remove it from ORACLE_API_KEYS.`,
      );
    }
  }

  for (const [provider, stats] of providerCounts) {
    if (stats.active === 0) {
      warn(
        `provider "${provider}" has no active (non-expired) oracle credentials; requests for this provider will be rejected until a new key is configured.`,
      );
    }
  }

  const rawCount = credentials.filter((credential) => !credential.hashed).length;
  if (rawCount > 0) {
    warn(
      `${rawCount} of ${credentials.length} oracle credentials are stored unhashed; ` +
        `use ${SHA256_PREFIX}<digest> so the environment holds a verifier rather than the key itself.`,
    );
  }

  return credentials;
}

/**
 * Whether `credential` has passed its configured expiration timestamp.
 *
 * Credentials without an `expiresAt` never expire.
 */
export function isCredentialExpired(
  credential: OracleCredential,
  now: Date = new Date(),
): boolean {
  return (
    credential.expiresAt !== undefined &&
    now.getTime() >= credential.expiresAt.getTime()
  );
}

/**
 * Filter a credential list down to the credentials that are active at `now`.
 */
export function getActiveOracleCredentials(
  credentials: readonly OracleCredential[],
  now: Date = new Date(),
): OracleCredential[] {
  return credentials.filter((credential) => !isCredentialExpired(credential, now));
}

/**
 * Resolve a presented API key to the provider it authenticates as, or `null`.
 *
 * Every credential is compared, with no early exit and with
 * `timingSafeEqual` over fixed-width digests, so neither the time taken nor
 * the number of comparisons reveals which provider matched, whether a matched
 * key has expired, or how many keys are configured.
 */
export function resolveOracleCredential(
  token: string | undefined,
  credentials: readonly OracleCredential[],
  now: Date = new Date(),
): OracleCredential | null {
  if (token === undefined || token === "") {
    return null;
  }

  const presented = sha256(token);
  let match: OracleCredential | null = null;

  for (const credential of credentials) {
    // Digests are always 32 bytes, so timingSafeEqual never throws on length.
    const hashMatches = crypto.timingSafeEqual(presented, credential.keyHash);
    const active = !isCredentialExpired(credential, now);
    if (hashMatches && active) {
      match = credential;
    }
  }

  return match;
}

/**
 * Whether `credential` may submit on behalf of `provider`.
 *
 * The wildcard development credential may act for anyone; a real credential
 * may act only for the provider it is bound to. This is the check that makes
 * the difference between "the caller holds a valid key" and "the caller holds
 * *this provider's* key".
 */
export function credentialCanSubmitFor(
  credential: OracleCredential,
  provider: string,
): boolean {
  return (
    credential.provider === WILDCARD_PROVIDER || credential.provider === provider
  );
}

/** Human-readable identity for logs. Never includes key material. */
export function credentialIdentity(credential: OracleCredential): string {
  return credential.provider;
}
