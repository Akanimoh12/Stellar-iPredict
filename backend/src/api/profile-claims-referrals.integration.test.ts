import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

import {
  closeTestApp,
  createTestApp,
  isTestDatabaseAvailable,
  truncateAll,
  type TestApp,
} from "../../test/setup.js";
import { winnerPayoutStroops } from "../db/bets.js";
import { stroopsToXlm, xlmToStroops } from "../lib/amount.js";

/**
 * Real-database coverage for #1172 (claimable), #1173 (referrals) and #1174
 * (categories): the SQL runs against the migrated schema, so joins, filters,
 * ordering and NUMERIC handling are what production executes.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbAvailable = await isTestDatabaseAvailable();

it("resolves database availability without throwing", () => {
  expect(typeof dbAvailable).toBe("boolean");
});

const USER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const CREATOR = Keypair.random().publicKey();
// `TIMESTAMP` columns carry no zone; node-postgres reads them as local time.
// Seed naive values and expect the same local reading so the suite passes in
// any TZ.
const local = (naive: string): string => new Date(naive).toISOString();
const FAR_FUTURE = "9999999999";
const PAST = "1000000000";

describe.skipIf(!dbAvailable)("Integration: profile claimable, referrals and categories", () => {
  let app: TestApp;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await closeTestApp(app);
  });

  beforeEach(async () => {
    await truncateAll(app.pool);
  });

  async function market(
    id: number,
    fields: {
      category?: string;
      resolved?: boolean;
      outcome?: boolean | null;
      cancelled?: boolean;
      end_time?: string;
      total_yes?: string;
      total_no?: string;
    } = {},
  ): Promise<void> {
    await app.pool.query(
      `INSERT INTO markets (id, question, category, end_time, total_yes, total_no, resolved, outcome, cancelled, creator)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        `Question ${id}?`,
        fields.category ?? "Crypto",
        fields.end_time ?? PAST,
        fields.total_yes ?? "0",
        fields.total_no ?? "0",
        fields.resolved ?? false,
        fields.outcome ?? null,
        fields.cancelled ?? false,
        CREATOR,
      ],
    );
  }

  async function bet(
    marketId: number,
    bettor: string,
    isYes: boolean,
    net: string,
    gross: string,
    claimed = false,
  ): Promise<void> {
    await app.pool.query(
      `INSERT INTO bets (market_id, bettor, net_amount, gross_amount, is_yes, claimed)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [marketId, bettor, net, gross, isYes, claimed],
    );
  }

  async function settledEvent(marketId: number, type: string, at: string, ledger: number): Promise<void> {
    await app.pool.query(
      `INSERT INTO events (ledger_seq, tx_hash, event_index, event_type, market_id, payload, created_at)
       VALUES ($1, $2, 0, $3, $4, '{}'::jsonb, $5)`,
      [ledger, String(ledger).padStart(64, "0"), type, marketId, at],
    );
  }

  describe("GET /api/v1/profile/:address/claimable (#1172)", () => {
    it("prices winnings with the contract formula and lists rewards and refunds", async () => {
      // Market 1: YES won. USER bet YES; pool 150 XLM, winning side 100 XLM.
      await market(1, { resolved: true, outcome: true, total_yes: "100.0000000", total_no: "50.0000000" });
      await bet(1, USER, true, "33.3333333", "34.0000000");
      await settledEvent(1, "market_resolved", "2026-03-01T00:00:00", 10);

      // Market 2: NO won, USER bet YES: claimable for points/tokens only.
      await market(2, { resolved: true, outcome: false, total_yes: "10.0000000", total_no: "5.0000000" });
      await bet(2, USER, true, "10.0000000", "10.2000000");
      await settledEvent(2, "market_resolved", "2026-03-02T00:00:00", 11);

      // Market 3: cancelled: the gross stake is refundable.
      await market(3, { cancelled: true, total_yes: "7.0000000" });
      await bet(3, USER, true, "7.0000000", "7.1500000");
      await settledEvent(3, "market_cancelled", "2026-03-03T00:00:00", 12);

      const res = await app.server.inject({ method: "GET", url: `/api/v1/profile/${USER}/claimable` });

      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toContain("no-store");
      const body = res.json();
      expect(body.total).toBe(3);

      const expectedPayout = stroopsToXlm(
        winnerPayoutStroops(xlmToStroops("33.3333333"), xlmToStroops("150"), xlmToStroops("100")),
      );
      expect(expectedPayout).toBe("49.9999999"); // integer division rounds down, as on-chain

      expect(body.claimable).toEqual([
        {
          market_id: "3",
          question: "Question 3?",
          kind: "refund",
          amount: "7.1500000",
          resolved_at: local("2026-03-03T00:00:00"),
        },
        {
          market_id: "2",
          question: "Question 2?",
          kind: "rewards",
          amount: "0.0000000",
          resolved_at: local("2026-03-02T00:00:00"),
        },
        {
          market_id: "1",
          question: "Question 1?",
          kind: "winnings",
          amount: expectedPayout,
          resolved_at: local("2026-03-01T00:00:00"),
        },
      ]);
    });

    it("excludes claimed bets, open markets and other users' bets", async () => {
      await market(1, { resolved: true, outcome: true, total_yes: "10", total_no: "10" });
      await bet(1, USER, true, "10", "10", true); // already claimed
      await market(2, { end_time: FAR_FUTURE, total_yes: "5" }); // still open
      await bet(2, USER, true, "5", "5");
      await market(3, { resolved: true, outcome: true, total_yes: "4", total_no: "1" });
      await bet(3, OTHER, true, "4", "4"); // someone else

      const res = await app.server.inject({ method: "GET", url: `/api/v1/profile/${USER}/claimable` });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ claimable: [], total: 0 });
    });

    it("drops a position once the indexer marks the bet claimed", async () => {
      await market(1, { resolved: true, outcome: true, total_yes: "10", total_no: "10" });
      await bet(1, USER, true, "10", "10");

      const before = await app.server.inject({ method: "GET", url: `/api/v1/profile/${USER}/claimable` });
      expect(before.json().total).toBe(1);

      // What indexer/src/handlers/claim.ts does when it processes the claim.
      await app.pool.query(`UPDATE bets SET claimed = true WHERE market_id = 1 AND bettor = $1`, [USER]);

      const after = await app.server.inject({ method: "GET", url: `/api/v1/profile/${USER}/claimable` });
      expect(after.json().total).toBe(0);
    });

    it("pays nothing when the winning side is empty (pool swept to fees)", async () => {
      await market(1, { resolved: true, outcome: true, total_yes: "0", total_no: "9" });
      await bet(1, USER, true, "0", "0");

      const res = await app.server.inject({ method: "GET", url: `/api/v1/profile/${USER}/claimable` });
      expect(res.json().claimable[0]).toMatchObject({ kind: "rewards", amount: "0.0000000" });
    });

    it("falls back to the market's updated_at once the settlement event is archived", async () => {
      await market(1, { resolved: true, outcome: true, total_yes: "1", total_no: "1" });
      await bet(1, USER, true, "1", "1");

      const res = await app.server.inject({ method: "GET", url: `/api/v1/profile/${USER}/claimable` });
      expect(res.json().claimable[0].resolved_at).toEqual(expect.any(String));
    });

    it("rejects an invalid address", async () => {
      const res = await app.server.inject({ method: "GET", url: "/api/v1/profile/not-an-address/claimable" });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("GET /api/v1/profile/:address/referrals (#1173)", () => {
    async function referral(referee: string, referrer: string, joinedAt: string, ledger: number): Promise<void> {
      await app.pool.query(
        `INSERT INTO referrals (referee, referrer, ledger_seq, joined_at) VALUES ($1, $2, $3, $4)`,
        [referee, referrer, ledger, joinedAt],
      );
    }

    it("returns count, earnings and a newest-first page of referred addresses", async () => {
      const referees = Array.from({ length: 3 }, () => Keypair.random().publicKey());
      await referral(referees[0]!, USER, "2026-01-01T00:00:00", 1);
      await referral(referees[1]!, USER, "2026-01-02T00:00:00", 2);
      await referral(referees[2]!, USER, "2026-01-03T00:00:00", 3);
      await referral(Keypair.random().publicKey(), OTHER, "2026-01-04T00:00:00", 4);
      await app.pool.query(
        `INSERT INTO referral_earnings (referrer, total_stroops, credited_count) VALUES ($1, 12345678, 4)`,
        [USER],
      );

      const res = await app.server.inject({
        method: "GET",
        url: `/api/v1/profile/${USER}/referrals?page=1&limit=2`,
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toContain("no-store");
      expect(res.json()).toEqual({
        referralCount: 3,
        totalEarnings: "1.2345678",
        totalEarningsStroops: "12345678",
        referrals: [
          { address: referees[2], joined_at: local("2026-01-03T00:00:00") },
          { address: referees[1], joined_at: local("2026-01-02T00:00:00") },
        ],
        page: 1,
        limit: 2,
        totalPages: 2,
      });

      const page2 = await app.server.inject({
        method: "GET",
        url: `/api/v1/profile/${USER}/referrals?page=2&limit=2`,
      });
      expect(page2.json().referrals).toEqual([
        { address: referees[0], joined_at: local("2026-01-01T00:00:00") },
      ]);
    });

    it("returns zeros for an address with no referrals", async () => {
      const res = await app.server.inject({ method: "GET", url: `/api/v1/profile/${USER}/referrals` });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        referralCount: 0,
        totalEarnings: "0.0000000",
        totalEarningsStroops: "0",
        referrals: [],
        page: 1,
        limit: 20,
        totalPages: 0,
      });
    });

    it("rejects invalid pagination and addresses", async () => {
      const badLimit = await app.server.inject({
        method: "GET",
        url: `/api/v1/profile/${USER}/referrals?limit=0`,
      });
      expect(badLimit.statusCode).toBe(400);

      const badAddress = await app.server.inject({ method: "GET", url: "/api/v1/profile/nope/referrals" });
      expect(badAddress.statusCode).toBe(400);
    });

    it("backfills from hot and archived events in migration 0033", async () => {
      const [a, b, c] = Array.from({ length: 3 }, () => Keypair.random().publicKey());
      const insertEvent = (table: string, ledger: number, type: string, payload: object) =>
        app.pool.query(
          `INSERT INTO ${table} (ledger_seq, tx_hash, event_index, event_type, payload)
           VALUES ($1, $2, 0, $3, $4::jsonb)`,
          [ledger, `${table}-${ledger}`.padEnd(64, "0"), type, JSON.stringify(payload)],
        );

      await insertEvent("events_archive", 1, "referral_registered", { user: a, referrer: USER });
      await insertEvent("events", 2, "referral_registered", { user: b, referrer: USER });
      await insertEvent("events", 3, "referral_registered", { user: c, referrer: null });
      await insertEvent("events_archive", 4, "referral_credited", { user: a, referrer: USER, amount: "500" });
      await insertEvent("events", 5, "referral_credited", { user: b, referrer: USER, amount: "250" });

      const migration = fs.readFileSync(
        path.resolve(__dirname, "../../../db/migrations/0033_referrals.sql"),
        "utf8",
      );
      const backfill = migration.slice(migration.indexOf("INSERT INTO referrals"));
      try {
        await app.pool.query(backfill);

        const res = await app.server.inject({ method: "GET", url: `/api/v1/profile/${USER}/referrals` });
        expect(res.json()).toMatchObject({
          referralCount: 2,
          totalEarningsStroops: "750",
          totalEarnings: "0.0000750",
        });
      } finally {
        await app.pool.query("TRUNCATE events_archive");
      }
    });
  });

  describe("GET /api/v1/categories (#1174)", () => {
    it("lists every contract category with open and total counts", async () => {
      await market(1, { category: "Crypto", end_time: FAR_FUTURE });
      await market(2, { category: "Crypto", end_time: FAR_FUTURE });
      await market(3, { category: "Crypto", resolved: true, outcome: true });
      await market(4, { category: "Sports", end_time: PAST }); // ended, not open
      await market(5, { category: "Sports", end_time: FAR_FUTURE, cancelled: true });

      const res = await app.server.inject({ method: "GET", url: "/api/v1/categories" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        categories: [
          { name: "Crypto", openMarkets: 2, totalMarkets: 3 },
          { name: "Sports", openMarkets: 0, totalMarkets: 2 },
          { name: "Politics", openMarkets: 0, totalMarkets: 0 },
          { name: "Entertainment", openMarkets: 0, totalMarkets: 0 },
          { name: "Science", openMarkets: 0, totalMarkets: 0 },
          { name: "Other", openMarkets: 0, totalMarkets: 0 },
        ],
      });
      expect(res.headers["cache-control"]).toContain("max-age=300");
    });

    it("appends a category it finds on an indexed market", async () => {
      await market(1, { category: "Weather", end_time: FAR_FUTURE });

      const res = await app.server.inject({ method: "GET", url: "/api/v1/categories" });
      expect(res.json().categories.at(-1)).toEqual({ name: "Weather", openMarkets: 1, totalMarkets: 1 });
    });

    it("serves the same body on the deprecated /api/categories alias", async () => {
      await market(1, { category: "Science", end_time: FAR_FUTURE });

      const v1 = await app.server.inject({ method: "GET", url: "/api/v1/categories" });
      const legacy = await app.server.inject({ method: "GET", url: "/api/categories" });

      expect(legacy.body).toBe(v1.body);
      expect(legacy.headers.deprecation).toEqual(expect.stringMatching(/^@\d+$/));
      expect(legacy.headers.sunset).toEqual(expect.any(String));
    });
  });
});
