import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import pg from "pg";

import { handleReferralRegisteredEvent } from "../../handlers/referral_registered.js";
import { handleReferralCreditedEvent } from "../../handlers/referral_credited.js";
import type { DbClient, DecodedContractEvent, RedisClient } from "../../types.js";

/**
 * #1173: the indexed referral numbers must equal the referral registry's
 * `get_referral_count` and `get_earnings`. A small model of the contract
 * (`register_referral` and `credit`, earnings cap included) generates a
 * seeded sequence of operations; the events it would emit run through the
 * real handlers against Postgres, and the stored totals are compared with the
 * model's getters.
 *
 * Uses TEST_DATABASE_URL when set (in an isolated schema), otherwise starts a
 * Postgres container like the other integration suites.
 */

const { Pool } = pg;
const SCHEMA_NAME = "referral_stats_it";

// The columns these handlers touch; mirrors db/migrations 0004, 0005, 0007, 0033.
const SCHEMA = `
  CREATE TABLE leaderboard (
    address CHAR(56) PRIMARY KEY,
    display_name VARCHAR(50),
    points BIGINT NOT NULL DEFAULT 0,
    won_bets INTEGER NOT NULL DEFAULT 0,
    lost_bets INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMP DEFAULT NOW()
  );
  CREATE TABLE events (
    id BIGSERIAL PRIMARY KEY,
    ledger_seq BIGINT NOT NULL,
    tx_hash CHAR(64) NOT NULL,
    event_index BIGINT NOT NULL,
    event_type VARCHAR(50) NOT NULL,
    market_id BIGINT,
    actor CHAR(56),
    payload JSONB,
    created_at TIMESTAMP DEFAULT NOW(),
    UNIQUE (tx_hash, event_index)
  );
  CREATE TABLE referrals (
    referee CHAR(56) PRIMARY KEY,
    referrer CHAR(56) NOT NULL,
    ledger_seq BIGINT NOT NULL,
    joined_at TIMESTAMP NOT NULL DEFAULT NOW(),
    CHECK (referee <> referrer)
  );
  CREATE TABLE referral_earnings (
    referrer CHAR(56) PRIMARY KEY,
    total_stroops NUMERIC(39,0) NOT NULL DEFAULT 0 CHECK (total_stroops >= 0),
    credited_count INTEGER NOT NULL DEFAULT 0 CHECK (credited_count >= 0),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
  );
`;

// ── Contract model ────────────────────────────────────────────────────────────

/** Deterministic PRNG so a failure reproduces. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function address(n: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let body = "";
  let x = n + 1;
  for (let i = 0; i < 55; i++) {
    body += alphabet[x % 32];
    x = Math.floor(x / 32) + i + n;
  }
  return `G${body}`;
}

/** The subset of ReferralRegistryContract that the getters depend on. */
class RegistryModel {
  private readonly profiles = new Map<string, string | null>();
  private readonly counts = new Map<string, number>();
  private readonly earnings = new Map<string, bigint>();
  readonly emitted: { topics: [string, string]; data: Record<string, unknown> }[] = [];

  constructor(private readonly earningsCap: bigint) {}

  registerReferral(user: string, referrer: string | null): void {
    if (this.profiles.has(user)) return; // AlreadyRegistered
    if (referrer === user) return; // SelfReferral
    this.profiles.set(user, referrer);
    if (referrer) this.counts.set(referrer, (this.counts.get(referrer) ?? 0) + 1);
    this.emitted.push({
      topics: ["referral", "registered"],
      data: { user, display_name: "player", referrer },
    });
  }

  credit(user: string, fee: bigint): void {
    const referrer = this.profiles.get(user) ?? null;
    const earned = referrer ? (this.earnings.get(referrer) ?? 0n) : 0n;
    if (referrer && earned + fee <= this.earningsCap) {
      this.earnings.set(referrer, earned + fee);
      this.emitted.push({ topics: ["referral", "credited"], data: { user, referrer, amount: fee } });
    } else {
      this.emitted.push({ topics: ["referral", "credited"], data: { user, referrer: null, amount: fee } });
    }
  }

  getReferralCount(user: string): number {
    return this.counts.get(user) ?? 0;
  }

  getEarnings(user: string): bigint {
    return this.earnings.get(user) ?? 0n;
  }
}

// ── Database ─────────────────────────────────────────────────────────────────

let container: StartedTestContainer | undefined;
let pool: pg.Pool;
const redis: RedisClient = { del: vi.fn().mockResolvedValue(1) };

beforeAll(async () => {
  let connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) {
    container = await new GenericContainer("postgres:16-alpine")
      // Throwaway container: trust auth, so no credential appears in the URL.
      .withEnvironment({ POSTGRES_HOST_AUTH_METHOD: "trust", POSTGRES_DB: "ipredict" })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();
    connectionString = `postgres://postgres@${container.getHost()}:${container.getMappedPort(5432)}/ipredict`;
  }

  const admin = new Pool({ connectionString });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA_NAME} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA_NAME}`);
  await admin.end();

  pool = new Pool({ connectionString, options: `-c search_path=${SCHEMA_NAME}` });
  await pool.query(SCHEMA);
});

afterAll(async () => {
  await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA_NAME} CASCADE`);
  await pool?.end();
  await container?.stop();
});

beforeEach(async () => {
  await pool.query("TRUNCATE leaderboard, events, referrals, referral_earnings RESTART IDENTITY");
});

async function replay(emitted: RegistryModel["emitted"], startLedger = 1): Promise<void> {
  const db = pool as unknown as DbClient;
  for (const [i, item] of emitted.entries()) {
    const event: DecodedContractEvent = {
      topics: item.topics,
      data: item.data,
      ledger: startLedger + i,
      txHash: (startLedger + i).toString(16).padStart(64, "0"),
    };
    if (item.topics[1] === "registered") {
      await handleReferralRegisteredEvent(event, db, redis);
    } else {
      await handleReferralCreditedEvent(event, db, redis);
    }
  }
}

async function indexedStats(addr: string): Promise<{ count: number; earnings: bigint }> {
  const count = await pool.query<{ n: number }>(
    "SELECT COUNT(*)::INT AS n FROM referrals WHERE referrer = $1",
    [addr],
  );
  const earned = await pool.query<{ total: string }>(
    "SELECT total_stroops::TEXT AS total FROM referral_earnings WHERE referrer = $1",
    [addr],
  );
  return { count: count.rows[0]!.n, earnings: BigInt(earned.rows[0]?.total ?? "0") };
}

describe("referral stats match the registry getters (#1173)", () => {
  it("on a seeded random sequence of registrations and credits", async () => {
    const random = mulberry32(1173);
    const model = new RegistryModel(5_000_000_000n); // 500 XLM cap, in stroops
    const people = Array.from({ length: 40 }, (_, i) => address(i));

    for (let step = 0; step < 400; step++) {
      const user = people[Math.floor(random() * people.length)]!;
      if (random() < 0.4) {
        const referrer = random() < 0.75 ? people[Math.floor(random() * people.length)]! : null;
        model.registerReferral(user, referrer);
      } else {
        model.credit(user, BigInt(Math.floor(random() * 300_000_000)));
      }
    }

    await replay(model.emitted);

    let referrersWithData = 0;
    for (const person of people) {
      const indexed = await indexedStats(person);
      expect(indexed.count, `count for ${person}`).toBe(model.getReferralCount(person));
      expect(indexed.earnings, `earnings for ${person}`).toBe(model.getEarnings(person));
      if (indexed.count > 0 && indexed.earnings > 0n) referrersWithData++;
    }
    // Guard against a vacuous pass: the sequence must exercise real referrals.
    expect(referrersWithData).toBeGreaterThan(3);
  });

  it("is idempotent when the same events are processed twice", async () => {
    const model = new RegistryModel(10n ** 18n);
    model.registerReferral(address(1), address(2));
    model.registerReferral(address(3), address(2));
    model.credit(address(1), 1_000n);
    model.credit(address(3), 2_500n);

    await replay(model.emitted);
    await replay(model.emitted); // same tx hashes → deduplicated

    expect(await indexedStats(address(2))).toEqual({ count: 2, earnings: 3_500n });
  });

  it("leaves earnings unchanged for credits the cap or a missing referrer redirected", async () => {
    const model = new RegistryModel(1_000n);
    model.registerReferral(address(1), address(2));
    model.registerReferral(address(4), null);
    model.credit(address(1), 900n); // paid
    model.credit(address(1), 200n); // would exceed the cap: returned to market
    model.credit(address(4), 50n); // no referrer

    await replay(model.emitted);

    expect(await indexedStats(address(2))).toEqual({ count: 1, earnings: 900n });
    const stored = await pool.query("SELECT COUNT(*)::INT AS n FROM events WHERE event_type = 'referral_credited'");
    expect(stored.rows[0].n).toBe(1);
  });
});
