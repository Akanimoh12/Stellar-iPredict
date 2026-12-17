import { NextRequest, NextResponse } from "next/server";
import {
  Keypair,
  Transaction,
  TransactionBuilder,
  Networks,
} from "@stellar/stellar-sdk";
import { createRateLimiter } from "@/services/limiter";

/**
 * ── Fee-bump signing (sponsor) ────────────────────────────────────────────────
 *
 * Why this exists (issue #807):
 *  Signing the fee-bump transaction used to happen in the BROWSER, with
 *  `NEXT_PUBLIC_SPONSOR_SECRET_KEY` — a Stellar secret key — shipped straight
 *  into the client JS bundle. Anyone who opened devtools could read it and
 *  drain the sponsor account. The fix: the secret key lives ONLY here, in
 *  `SPONSOR_SECRET_KEY` (no `NEXT_PUBLIC_` prefix, so it's server-side only),
 *  and the browser asks this route to wrap + sign the fee bump instead of
 *  doing it itself.
 *
 *  The browser already signed its own (inner) transaction with the user's
 *  wallet before calling this route — this route only ever adds a fee bump
 *  envelope around an already-signed transaction. It cannot alter what the
 *  user signed, and the bump cap is computed here (never trusted from the
 *  client), capped the same way the old client-side code capped it.
 */

export const runtime = "nodejs";

const MAX_BODY_BYTES = 8 * 1024;
const FEE_BUMP_MULTIPLIER = 2;
const MAX_BUMP_STROOPS = 5_000_000; // hard ceiling: 0.5 XLM

const RATE_LIMIT = 20; // requests
const RATE_WINDOW_MS = 10_000; // per 10s per IP
const limiter = createRateLimiter({ limit: RATE_LIMIT, windowMs: RATE_WINDOW_MS });

const IS_DEV = process.env.NODE_ENV !== "production";

function networkPassphrase(): string {
  if (process.env.NEXT_PUBLIC_NETWORK === "testnet") return Networks.TESTNET;
  return process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE || Networks.PUBLIC;
}

/** Same allowlist convention as `app/api/rpc/route.ts`. */
function allowedOrigins(): string[] {
  const list = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const vercel = process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null;
  if (vercel) list.push(vercel);
  return list;
}

function originAllowed(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  const referer = req.headers.get("referer");
  const source = origin || referer || "";

  if (IS_DEV && (source.includes("localhost") || source.includes("127.0.0.1"))) {
    return true;
  }

  const allow = allowedOrigins();
  if (allow.length === 0) return IS_DEV;
  return allow.some((o) => source.startsWith(o));
}

interface FeeBumpRequestBody {
  signedTxXdr?: unknown;
  preparedFee?: unknown;
}

export async function POST(req: NextRequest) {
  if (!originAllowed(req)) {
    return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
  }

  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown";
  const rate = limiter.check(ip);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded" },
      { status: 429, headers: { "retry-after": String(Math.ceil(rate.retryAfterMs / 1000)) } }
    );
  }

  // No sponsor configured — tell the caller to submit unbumped (user pays).
  const sponsorSecret = process.env.SPONSOR_SECRET_KEY;
  if (!sponsorSecret) {
    return NextResponse.json({ sponsored: false });
  }

  const contentLength = req.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Request body too large" }, { status: 413 });
  }

  let body: FeeBumpRequestBody;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { signedTxXdr, preparedFee } = body;
  if (typeof signedTxXdr !== "string" || typeof preparedFee !== "string") {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const preparedFeeNum = Number.parseInt(preparedFee, 10);
  if (!Number.isFinite(preparedFeeNum) || preparedFeeNum <= 0) {
    return NextResponse.json({ error: "Invalid preparedFee" }, { status: 400 });
  }

  try {
    const passphrase = networkPassphrase();
    const innerTx = TransactionBuilder.fromXDR(signedTxXdr, passphrase);
    if (!(innerTx instanceof Transaction)) {
      return NextResponse.json({ error: "Unsupported transaction type" }, { status: 400 });
    }

    const sponsorKeypair = Keypair.fromSecret(sponsorSecret);
    const bumpCap = Math.min(
      Math.ceil(preparedFeeNum * FEE_BUMP_MULTIPLIER),
      MAX_BUMP_STROOPS
    ).toString();

    const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
      sponsorKeypair,
      bumpCap,
      innerTx,
      passphrase
    );
    feeBumpTx.sign(sponsorKeypair);

    return NextResponse.json({ sponsored: true, feeBumpXdr: feeBumpTx.toXDR() });
  } catch (err) {
    // Fail open: the caller falls back to submitting the user-paid tx as-is.
    console.error("[iPredict] fee-bump route failed:", err);
    return NextResponse.json({ sponsored: false });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Use POST" }, { status: 405 });
}
