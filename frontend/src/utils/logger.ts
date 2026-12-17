import { truncateAddress } from "@/utils/helpers";

/**
 * Structured client logger (#820).
 *
 * Every line has a level, a scope and an optional context object, and is
 * redacted before it reaches the console: transaction XDR and secret keys are
 * dropped and account/contract addresses are shortened. Transaction hashes are
 * public and needed for support, so they are kept.
 *
 * `debug` and `info` are silent in production.
 */

type LogLevel = "debug" | "info" | "warn" | "error";
export type LogContext = Record<string, unknown>;

const MAX_DEPTH = 4; // also bounds circular references

// Not \b: cache keys embed addresses after "_", a word character. The leading
// character is captured because older Safari cannot parse lookbehind.
const XDR_RE = /[A-Za-z0-9+/]{100,}={0,2}/g;
const SECRET_KEY_RE = /(^|[^A-Z0-9])S[A-Z2-7]{55}(?![A-Z0-9])/g;
const ADDRESS_RE = /(^|[^A-Z0-9])([GC][A-Z2-7]{55})(?![A-Z0-9])/g;

function redactString(value: string): string {
  return value
    .replace(XDR_RE, "[redacted xdr]")
    .replace(SECRET_KEY_RE, "$1[redacted key]")
    .replace(ADDRESS_RE, (_, before, address) => before + truncateAddress(address));
}

function redact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactString(value);
  if (typeof value !== "object" || value === null) return value;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (value instanceof Error) {
    // Error fields are non-enumerable, and wallet/HTTP errors can carry whole
    // requests as extra properties, so pick the useful fields explicitly.
    return redact({ name: value.name, message: value.message, stack: value.stack }, depth);
  }
  if (ArrayBuffer.isView(value)) return "[binary]";
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      /xdr/i.test(key) ? "[redacted xdr]" : redact(item, depth + 1),
    ])
  );
}

export function createLogger(scope: string) {
  const write = (level: LogLevel) => (message: string, context?: LogContext) => {
    const verbose = level === "debug" || level === "info";
    if (verbose && process.env.NODE_ENV === "production") return;
    const line = `[iPredict][${scope}] ${redactString(message)}`;
    if (context) console[level](line, redact(context));
    else console[level](line);
  };

  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
  };
}
