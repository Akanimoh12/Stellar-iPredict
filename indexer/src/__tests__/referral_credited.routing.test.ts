import { describe, expect, it, vi } from "vitest";

// bet_placed.ts currently does not parse on this branch (unresolved merge
// markers upstream); the route under test never touches it, so stub it.
vi.mock("../handlers/bet_placed.js", () => ({
  decodeBetPlacedEvent: vi.fn(),
  handleBetPlacedEvent: vi.fn(),
  isBetPlacedTopic: () => false,
}));

import { writeEventToDb } from "../event-router.js";
import type { DbClient } from "../types.js";

const ALICE = "GALICE" + "A".repeat(50);
const BOB = "GBOB" + "B".repeat(52);

describe("event router: referral:credited (#1173)", () => {
  it("routes the registry's credit event to its handler instead of the dead-letter queue", async () => {
    const query = vi.fn(async () => ({ rowCount: 1, rows: [] }));
    await writeEventToDb(
      { topics: ["referral", "credited"], data: { user: ALICE, referrer: BOB, amount: 5n }, ledger: 9, txHash: "a".repeat(64) },
      { query } as unknown as DbClient,
      { del: vi.fn().mockResolvedValue(1) },
    );

    const sql = query.mock.calls.map(([text]) => String(text));
    expect(sql.some((text) => text.includes("referral_earnings"))).toBe(true);
    expect(sql.some((text) => text.includes("dead_letter"))).toBe(false);
  });
});
