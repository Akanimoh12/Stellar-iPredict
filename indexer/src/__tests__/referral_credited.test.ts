import { describe, expect, it, vi } from "vitest";

import {
  decodeReferralCreditedEvent,
  handleReferralCreditedEvent,
  REFERRAL_CREDIT_POINTS,
} from "../handlers/referral_credited.js";
import { handleReferralRegisteredEvent } from "../handlers/referral_registered.js";
import { handleClaim } from "../handlers/claim.js";
import {
  invalidateClaimable,
  invalidateOnMarketCancelled,
  invalidateOnMarketCreated,
  invalidateOnMarketResolved,
} from "../cache.js";
import type { DbClient, DecodedContractEvent, RedisClient } from "../types.js";

const ALICE = "GALICE" + "A".repeat(50);
const BOB = "GBOB" + "B".repeat(52);

function creditedEvent(data: unknown): DecodedContractEvent {
  return { topics: ["referral", "credited"], data, ledger: 77, txHash: "c".repeat(64) };
}

function fakeDb(inserted = true) {
  const query = vi.fn(async (text: string) =>
    text.includes("INSERT INTO events") ? { rowCount: inserted ? 1 : 0, rows: [] } : { rowCount: 1, rows: [] },
  );
  return { db: { query } as unknown as DbClient, query };
}

const redis = (): RedisClient & { del: ReturnType<typeof vi.fn> } => ({ del: vi.fn().mockResolvedValue(1) });

describe("referral_credited decoding (#1173)", () => {
  it("decodes object payloads, keeping i128 amounts exact", () => {
    expect(
      decodeReferralCreditedEvent(creditedEvent({ user: ALICE, referrer: BOB, amount: 123456789012345678901n })),
    ).toEqual({ user: ALICE, referrer: BOB, amount: "123456789012345678901" });
  });

  it("decodes tuple payloads and a missing referrer", () => {
    expect(decodeReferralCreditedEvent(creditedEvent([ALICE, null, "50"]))).toEqual({
      user: ALICE,
      referrer: null,
      amount: "50",
    });
  });

  it("rejects malformed payloads", () => {
    expect(() => decodeReferralCreditedEvent(creditedEvent({ user: "nope", amount: 1 }))).toThrow();
    expect(() => decodeReferralCreditedEvent(creditedEvent({ user: ALICE, referrer: BOB, amount: -1 }))).toThrow();
    expect(() => decodeReferralCreditedEvent(creditedEvent({ user: ALICE, referrer: "x", amount: 1 }))).toThrow();
  });
});

describe("referral_credited handler (#1173)", () => {
  it("adds the fee to the referrer's earnings and awards the bonus points", async () => {
    const { db, query } = fakeDb();
    const r = redis();
    await handleReferralCreditedEvent(creditedEvent({ user: ALICE, referrer: BOB, amount: 900n }), db, r);

    const sql = query.mock.calls.map(([text]) => text as string);
    expect(sql[0]).toContain("INSERT INTO events");
    expect(query.mock.calls[0]![1]).toEqual(expect.arrayContaining(["referral_credited", BOB]));
    expect(JSON.parse(query.mock.calls[0]![1]![6] as string)).toMatchObject({ points: REFERRAL_CREDIT_POINTS });

    const earnings = query.mock.calls.find(([text]) => (text as string).includes("referral_earnings"));
    expect(earnings?.[1]).toEqual([BOB, "900"]);
    const leaderboard = query.mock.calls.find(([text]) => (text as string).includes("INSERT INTO leaderboard"));
    expect(leaderboard?.[1]).toEqual([BOB, REFERRAL_CREDIT_POINTS]);
    expect(r.del).toHaveBeenCalled();
  });

  it("stores nothing when the fee went back to the market", async () => {
    const { db, query } = fakeDb();
    await handleReferralCreditedEvent(creditedEvent({ user: ALICE, referrer: null, amount: 900n }), db, redis());
    expect(query).not.toHaveBeenCalled();
  });

  it("does not double-count a replayed event", async () => {
    const { db, query } = fakeDb(false);
    await handleReferralCreditedEvent(creditedEvent({ user: ALICE, referrer: BOB, amount: 900n }), db, redis());
    expect(query).toHaveBeenCalledTimes(1); // only the deduplicated events insert
  });
});

describe("referral_registered writes the durable referral row (#1173)", () => {
  it("records referee → referrer at the event's ledger", async () => {
    const { db, query } = fakeDb();
    await handleReferralRegisteredEvent(
      { topics: ["referral", "registered"], data: { user: ALICE, referrer: BOB }, ledger: 42, txHash: "d".repeat(64) },
      db,
      redis(),
    );
    const row = query.mock.calls.find(([text]) => (text as string).includes("INSERT INTO referrals"));
    expect(row?.[1]).toEqual([ALICE, BOB, 42]);
    expect(row?.[0]).toContain("ON CONFLICT (referee) DO NOTHING");
  });

  it("writes no referral row without a referrer", async () => {
    const { db, query } = fakeDb();
    await handleReferralRegisteredEvent(
      { topics: ["referral", "registered"], data: { user: ALICE }, ledger: 42, txHash: "e".repeat(64) },
      db,
      redis(),
    );
    expect(query.mock.calls.some(([text]) => (text as string).includes("INSERT INTO referrals"))).toBe(false);
  });
});

describe("cache invalidation for the new endpoints", () => {
  it("evicts the claimer's claimable list on a claim event (#1172)", async () => {
    const r = redis();
    await handleClaim(
      { topics: ["reward_claimed", 1, ALICE], data: { market_id: 1, user: ALICE }, ledger: 1n, txHash: "f".repeat(64) },
      { db: { query: vi.fn().mockResolvedValue({ rowCount: 1 }) }, redis: r, logger: { warn: vi.fn() } },
    );
    expect(r.del).toHaveBeenCalledWith(`ipredict:v1:claimable:${ALICE}`);
  });

  it("exposes a direct claimable eviction", async () => {
    const r = redis();
    await invalidateClaimable(r, BOB);
    expect(r.del).toHaveBeenCalledWith(`ipredict:v1:claimable:${BOB}`);
  });

  it("evicts category counts when a market is created, resolved or cancelled (#1174)", async () => {
    for (const run of [
      (r: RedisClient) => invalidateOnMarketCreated(r),
      (r: RedisClient) => invalidateOnMarketResolved(r, 3),
      (r: RedisClient) => invalidateOnMarketCancelled(r, 3),
    ]) {
      const r = redis();
      await run(r);
      expect(r.del).toHaveBeenCalledWith("ipredict:v1:categories:all");
    }
  });
});
