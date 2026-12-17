import { NextRequest, NextResponse } from "next/server";
import { createRateLimiter } from "@/services/limiter";

/**
 * ── Soroban RPC Proxy ────────────────────────────────────────────────────────
 *
 * Why this exists:
 *  1. SECURITY — the real (paid) QuickNode endpoint URL lives ONLY on the server
 *     (`SOROBAN_RPC_URL`, no NEXT_PUBLIC_ prefix), so it is never shipped in the
 *     browser bundle. Random people can't scrape it and burn our credits.
 *  2. ABUSE CONTROL — requests are only accepted from our own deployed origin
 *     (allowlist), are method-restricted, and are per-IP rate limited.
 *  3. COST / SCALE — identical read calls (simulateTransaction, getLedgerEntries,
 *     …) are cached and COLLAPSED for a short window, so 200 users hitting
 *     "get markets" in the same second become ~1 upstream call instead of 200.
 *
 * The frontend points NEXT_PUBLIC_SOROBAN_RPC_URL at "/api/rpc" (same-origin),
 * and this handler forwards to the real RPC behind the scenes.
 */

export const runtime = "edge";

/** Maximum JSON-RPC payload accepted by the proxy (issue #818). */
const MAX_RPC_BODY_BYTES = 16 * 1024;

// ── Config (server-side env — NOT exposed to the browser) ─────────────────────
//
// Read/write split: reads are high-volume, low-value, idempotent — serve them
// from the free PUBLIC RPC so we don't burn metered (QuickNode) credits on
// data that's safe to retry. Writes are low-volume, high-value (a user's bet /
// claim) — route them to the private RPC for reliability and confirmation speed.
//
//   PUBLIC_RPC_URL   → reads  (default: community RPC)
//   SOROBAN_RPC_URL  → writes (default: same public RPC, until QuickNode set)
//
// Set SOROBAN_RPC_URL to your QuickNode endpoint and leave PUBLIC_RPC_URL unset
// to get the cost-optimal split automatically.

// Resolve at request-time (not module load) so env is always current.
function publicRpc(): string {
  return process.env.PUBLIC_RPC_URL ||
    (process.env.NEXT_PUBLIC_NETWORK === "testnet"
      ? "https://soroban-testnet.stellar.org"
      : "https://mainnet.sorobanrpc.com");
}
function privateRpc(): string {
  return process.env.SOROBAN_RPC_URL || publicRpc();
}

/**
 * Comma-separated list of allowed origins, e.g.
 *   "https://ipredict.vercel.app,https://www.ipredict.app"
 * If unset, we fall back to VERCEL_URL (the current deployment) only.
 * Localhost is always allowed in development.
 */
function allowedOrigins(): string[] {
  const list = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const vercel = process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null;
  if (vercel) list.push(vercel);
  return list;
}

const IS_DEV = process.env.NODE_ENV !== "production";

// ── Method allowlist ──────────────────────────────────────────────────────────
// Only methods the app actually uses. Everything else is rejected so the proxy
// can't be turned into a general-purpose open RPC relay.

// Method names below are the actual JSON-RPC methods the Stellar SDK's
// rpc.Server emits (verified against @stellar/stellar-sdk). Note: account
// lookups go through getLedgerEntries — there is no "getAccount" RPC method.
const READ_METHODS = new Set([
  "simulateTransaction",
  "getLedgerEntries",
  "getLatestLedger",
  "getNetwork",
  "getEvents",
  // SDK housekeeping calls — cheap, safe, sometimes issued automatically.
  "getHealth",
  "getFeeStats",
  "getVersionInfo",
]);

const WRITE_METHODS = new Set([
  "sendTransaction",
  "getTransaction", // polling a submitted tx — must NOT be cached
  "getTransactions",
]);

function isAllowedMethod(method: string): boolean {
  return READ_METHODS.has(method) || WRITE_METHODS.has(method);
}

/** Reads are cacheable; writes and tx-status polls are never cached. */
function isCacheable(method: string): boolean {
  return READ_METHODS.has(method) && method !== "getEvents";
}

// ── In-memory short-TTL response cache + in-flight de-duplication ─────────────
// Edge runtime keeps this per-instance. Even a 2–4s TTL collapses launch-spike
// bursts massively, because a viral spike is many identical reads in seconds.

interface CacheEntry {
  body: string;
  expiry: number;
}
// Keep state on globalThis so the cache and in-flight collapse survive route
// module re-evaluation in edge workers (the edge runtime may load a route more
// than once in the same instance during a deployment).
const rpcState = (() => {
  const key = Symbol.for("ipredict.rpc-state");
  const root = globalThis as typeof globalThis & {
    [key]?: { cache: Map<string, CacheEntry>; inflight: Map<string, Promise<string>> };
  };
  return (root[key] ??= { cache: new Map(), inflight: new Map() });
})();
const CACHE = rpcState.cache;
const INFLIGHT = rpcState.inflight;
const READ_TTL_MS = 3_000; // 3s — short enough to stay fresh, long enough to collapse spikes
const CACHE_MAX = 500; // cap entries to bound memory

function cacheKey(method: string, params: unknown): string {
  return method + ":" + JSON.stringify(params ?? null);
}

function pruneCache(now: number) {
  if (CACHE.size <= CACHE_MAX) return;
  for (const [k, v] of CACHE) {
    if (v.expiry <= now) CACHE.delete(k);
    if (CACHE.size <= CACHE_MAX) break;
  }
}

// ── Per-IP rate limiting (fixed window, per edge instance) ────────────────────
// The limiter itself lives in services/limiter.ts so it can be unit-tested and
// reused; here we only pick the budget.

const RATE_LIMIT = 60; // requests
const RATE_WINDOW_MS = 10_000; // per 10s per IP  → ~6 req/s sustained per client

const limiter = createRateLimiter({ limit: RATE_LIMIT, windowMs: RATE_WINDOW_MS });

/**
 * Vercel overwrites this header at its edge before forwarding a request to the
 * function. Do not use `x-forwarded-for` or `x-real-ip`: callers can supply
 * those headers themselves and bypass a per-IP limit.
 */
function trustedClientIp(req: NextRequest): string {
  return req.headers.get("x-vercel-forwarded-for")?.trim() || "unknown";
}

// ── Origin check ──────────────────────────────────────────────────────────────

function originAllowed(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  const referer = req.headers.get("referer");
  const source = origin || referer || "";

  if (IS_DEV && (source.includes("localhost") || source.includes("127.0.0.1"))) {
    return true;
  }

  const allow = allowedOrigins();
  // If no allowlist is configured at all, fail closed in prod (don't be an open relay).
  if (allow.length === 0) return IS_DEV;

  return allow.some((o) => source.startsWith(o));
}

// ── Handler ───────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  const now = Date.now();

  // 1) Origin allowlist — block requests not coming from our own site.
  if (!originAllowed(req)) {
    return NextResponse.json(
      { error: "Forbidden origin" },
      { status: 403 }
    );
  }

  // 2) Rate limit per IP.
  const ip = trustedClientIp(req);
  const rate = limiter.check(ip, now);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded" },
      {
        status: 429,
        headers: {
          // Standard hints so clients back off instead of hammering us harder.
          "retry-after": String(Math.ceil(rate.retryAfterMs / 1000)),
          "x-ratelimit-limit": String(rate.limit),
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.ceil(rate.resetAt / 1000)),
        },
      }
    );
  }

  // 3) Parse + validate the JSON-RPC body.
  let payload: { method?: string; params?: unknown; id?: unknown; jsonrpc?: string };
  try {
    const contentLength = req.headers.get("content-length");
    if (contentLength && Number(contentLength) > MAX_RPC_BODY_BYTES) {
      return NextResponse.json({ error: "Request body too large" }, { status: 413 });
    }
    payload = JSON.parse(await readBodyWithLimit(req));
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: "Request body too large" }, { status: 413 });
    }
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const method = typeof payload?.method === "string" ? payload.method : "";
  if (!method || !isAllowedMethod(method)) {
    return NextResponse.json(
      { error: `Method not allowed: ${method || "(none)"}` },
      { status: 403 }
    );
  }

  const bodyStr = JSON.stringify(payload);

  // 4) Cacheable reads: serve from cache / collapse in-flight duplicates.
  if (isCacheable(method)) {
    const key = cacheKey(method, payload.params);

    const hit = CACHE.get(key);
    if (hit && hit.expiry > now) {
      return jsonRpcResponse(hit.body, payload.id, true);
    }

    const inflight = INFLIGHT.get(key);
    if (inflight) {
      const body = await inflight;
      return jsonRpcResponse(body, payload.id, true);
    }

    const fetchPromise = forwardToUpstream(bodyStr, publicRpc())
      .then((body) => {
        CACHE.set(key, { body, expiry: Date.now() + READ_TTL_MS });
        pruneCache(Date.now());
        return body;
      })
      .finally(() => INFLIGHT.delete(key));

    INFLIGHT.set(key, fetchPromise);
    const body = await fetchPromise;
    return jsonRpcResponse(body, payload.id, false);
  }

  // 5) Uncached: reads (getEvents) → public; writes + tx-status polls → private.
  //    Writes are the only thing we spend private-RPC credits on.
  const upstream = WRITE_METHODS.has(method) ? privateRpc() : publicRpc();
  const body = await forwardToUpstream(bodyStr, upstream);
  return jsonRpcResponse(body, payload.id, false);
}

class RequestBodyTooLargeError extends Error {}

/** Read chunked requests without allowing an attacker to bypass Content-Length checks. */
async function readBodyWithLimit(req: Request): Promise<string> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RPC_BODY_BYTES) {
        await reader.cancel();
        throw new RequestBodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

// ── Helpers ─────────────────────────────────────────────────────────────────

async function forwardToUpstream(bodyStr: string, upstream: string): Promise<string> {
  const res = await fetch(upstream, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bodyStr,
  });
  return res.text();
}

/**
 * Return the cached/forwarded JSON-RPC body. We re-stamp the `id` to match THIS
 * request (the SDK matches responses to request ids; a collapsed cache hit would
 * otherwise carry the first requester's id).
 */
function jsonRpcResponse(body: string, id: unknown, cached: boolean): NextResponse {
  let out = body;
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      parsed.id = id ?? parsed.id ?? null;
      out = JSON.stringify(parsed);
    }
  } catch {
    // upstream returned non-JSON (error page) — pass through as-is
  }
  return new NextResponse(out, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-rpc-cache": cached ? "HIT" : "MISS",
      "cache-control": "no-store",
    },
  });
}

// Block other verbs explicitly.
export async function GET() {
  return NextResponse.json({ error: "Use POST" }, { status: 405 });
}
