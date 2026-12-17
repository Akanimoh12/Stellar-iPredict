// @vitest-environment node
//
// Real ed25519 signing below needs a real Uint8Array/Buffer prototype chain.
// Under jsdom, a duplicated `buffer` polyfill instance breaks `instanceof
// Uint8Array` checks deep in @noble/ed25519 — this route has no DOM
// dependency, so run it in the plain Node environment instead.
import { describe, it, expect, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  Keypair,
  Account,
  Asset,
  Operation,
  TransactionBuilder,
  FeeBumpTransaction,
  Networks,
} from "@stellar/stellar-sdk";

vi.stubEnv("ALLOWED_ORIGINS", "https://ipredict-stellar.vercel.app");
vi.stubEnv("NODE_ENV", "production");
vi.stubEnv("NEXT_PUBLIC_NETWORK_PASSPHRASE", Networks.TESTNET);

// Import after env is set (vite-node executes top-level statements in source
// order, unlike hoisted browser ESM) so the route picks up the stubbed env.
import { POST, GET } from "@/app/api/fee-bump/route";

const ALLOWED = "https://ipredict-stellar.vercel.app";

// `Keypair.random()` pulls from a CSPRNG that noble/ed25519 doesn't resolve
// correctly under jsdom's crypto shim — a deterministic seed sidesteps that
// entirely and needs no randomness for what these tests check.
let seedCounter = 0;
function testKeypair(): Keypair {
  seedCounter += 1;
  return Keypair.fromRawEd25519Seed(Buffer.alloc(32, seedCounter));
}

/** A validly-signed, self-contained transaction — no network access needed. */
function buildSignedTx(signer = testKeypair()): string {
  const account = new Account(signer.publicKey(), "1");
  const tx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: signer.publicKey(),
        asset: Asset.native(),
        amount: "1",
      })
    )
    .setTimeout(30)
    .build();
  tx.sign(signer);
  return tx.toXDR();
}

function makeReq(body: unknown, ip = "10.0.0.1"): NextRequest {
  return new NextRequest("https://ipredict-stellar.vercel.app/api/fee-bump", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ALLOWED,
      "x-forwarded-for": ip,
    },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("ALLOWED_ORIGINS", "https://ipredict-stellar.vercel.app");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_PUBLIC_NETWORK_PASSPHRASE", Networks.TESTNET);
});

describe("fee-bump route", () => {
  it("reports unsponsored when no SPONSOR_SECRET_KEY is configured", async () => {
    vi.stubEnv("SPONSOR_SECRET_KEY", "");
    const res = await POST(makeReq({ signedTxXdr: buildSignedTx(), preparedFee: "1000" }, "10.0.0.2"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sponsored: false });
  });

  it("never reaches the signing path without a sponsor key — no secret can leak", async () => {
    vi.stubEnv("SPONSOR_SECRET_KEY", "");
    // Garbage XDR would blow up signing if the route tried it — proves the
    // "no sponsor" branch returns before ever touching the transaction.
    const res = await POST(makeReq({ signedTxXdr: "not-a-real-xdr", preparedFee: "1000" }, "10.0.0.3"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sponsored: false });
  });

  it("returns a signed fee-bump wrapping the given transaction when a sponsor is configured", async () => {
    const sponsor = testKeypair();
    vi.stubEnv("SPONSOR_SECRET_KEY", sponsor.secret());

    const innerXdr = buildSignedTx();
    const res = await POST(makeReq({ signedTxXdr: innerXdr, preparedFee: "1000" }, "10.0.0.4"));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.sponsored).toBe(true);
    expect(typeof data.feeBumpXdr).toBe("string");

    const parsed = TransactionBuilder.fromXDR(data.feeBumpXdr, Networks.TESTNET);
    const innerParsed = TransactionBuilder.fromXDR(innerXdr, Networks.TESTNET);
    expect(parsed).toBeInstanceOf(FeeBumpTransaction);
    expect((parsed as FeeBumpTransaction).innerTransaction.toXDR()).toBe(innerParsed.toXDR());
  });

  it("caps the fee bump regardless of the client-supplied preparedFee", async () => {
    const sponsor = testKeypair();
    vi.stubEnv("SPONSOR_SECRET_KEY", sponsor.secret());

    // An absurdly large preparedFee must not produce an uncapped fee bump.
    const res = await POST(
      makeReq({ signedTxXdr: buildSignedTx(), preparedFee: "999999999999" }, "10.0.0.5")
    );
    const data = await res.json();
    const parsed = TransactionBuilder.fromXDR(data.feeBumpXdr, Networks.TESTNET);
    expect(Number(parsed.fee)).toBeLessThanOrEqual(10_000_000); // generous slack above the 0.5 XLM cap
  });

  it("rejects a disallowed origin with 403", async () => {
    const req = new NextRequest("https://ipredict-stellar.vercel.app/api/fee-bump", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "x-forwarded-for": "10.0.0.6",
      },
      body: JSON.stringify({ signedTxXdr: "x", preparedFee: "1000" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
  });

  it("rejects oversized request bodies", async () => {
    vi.stubEnv("SPONSOR_SECRET_KEY", testKeypair().secret());
    const req = new NextRequest("https://ipredict-stellar.vercel.app/api/fee-bump", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ALLOWED,
        "content-length": "999999",
        "x-forwarded-for": "10.0.0.7",
      },
      body: JSON.stringify({ signedTxXdr: "x", preparedFee: "1000" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(413);
  });

  it("rejects a malformed body", async () => {
    vi.stubEnv("SPONSOR_SECRET_KEY", testKeypair().secret());
    const res = await POST(makeReq({ signedTxXdr: 123, preparedFee: "1000" }, "10.0.0.8"));
    expect(res.status).toBe(400);
  });

  it("fails closed (unsponsored) on an unparseable transaction instead of throwing", async () => {
    vi.stubEnv("SPONSOR_SECRET_KEY", testKeypair().secret());
    const res = await POST(makeReq({ signedTxXdr: "not-a-real-xdr", preparedFee: "1000" }, "10.0.0.9"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sponsored: false });
  });

  it("rejects GET", async () => {
    const res = await GET();
    expect(res.status).toBe(405);
  });
});
