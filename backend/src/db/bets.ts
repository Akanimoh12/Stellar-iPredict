import { Pool, types } from "pg";
import type { BetRow } from "./types.js";
import type { Queryable } from "./markets.js";
import { stroopsToXlm, xlmToStroops } from "../lib/amount.js";
import { decodeCursor, encodeCursor } from "../lib/pagination.js";

// Ensure the pg driver returns NUMERIC as a string rather than parsing it as a lossy JS number
types.setTypeParser(types.builtins.NUMERIC, (val: string) => val);

// ── Types ─────────────────────────────────────────────────────────────────────

/** A single bet placed by a user on a market (in-memory store shape). */
export interface Bet {
  address: string;
  amount: number | string;
  isYes: boolean;
  claimed: boolean;
}

/** Paginated response from getBetsByMarket (in-memory) or getBetsByMarketFromDb. */
export interface PaginatedBets {
  bets: BetRow[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export type BetAnomalyReviewOutcome = "confirmed" | "false_positive" | "inconclusive";

export interface BetAnomalyAlert {
  market_id: string;
  window_start: Date;
  bettor_count: number;
  recent_net_amount: string;
  same_side_share: string;
  reviewed_at: Date | null;
  review_outcome: BetAnomalyReviewOutcome | null;
  review_note: string | null;
}

export interface BetAnomalyReviewMetrics {
  flagged: number;
  reviewed: number;
  falsePositives: number;
  falsePositiveRate: number | null;
}

// Re-export for backwards compatibility
export type { BetRow };

// ── Module-private in-memory store (used by tests) ────────────────────────────

const store = new Map<number, Bet[]>();

/** In-memory paginated bets — used by unit tests and the stats aggregator. */
export interface InMemoryPaginatedBets {
  bets: Bet[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Retrieve a paginated list of bets for a given market from the in-memory store.
 *
 * @param marketId - The market to query (must be >= 0).
 * @param page     - 0-based page index (must be >= 0).
 * @param limit    - Number of bets per page (must be > 0).
 */
export function getBetsByMarket(
  marketId: number,
  page: number,
  limit: number,
): InMemoryPaginatedBets {
  const empty: InMemoryPaginatedBets = {
    bets: [],
    total: 0,
    page,
    limit,
    totalPages: 0,
  };

  if (typeof marketId !== "number" || marketId < 0) return empty;
  if (typeof page !== "number" || page < 0) return empty;
  if (typeof limit !== "number" || limit <= 0) return empty;

  const bets = store.get(marketId) ?? [];
  const total = bets.length;
  const totalPages = Math.ceil(total / limit);
  const offset = page * limit;
  const sliced = bets.slice(offset, offset + limit);

  return { bets: sliced, total, page, limit, totalPages };
}

// ── DB-backed public API ──────────────────────────────────────────────────────

/**
 * Retrieve a paginated list of bets for a given market from the database.
 *
 * This is the primary production function — used by the cached API route.
 *
 * @param marketId - The market to query (positive integer).
 * @param page     - 1-based page index (must be >= 1).
 * @param limit    - Number of bets per page (must be between 1 and 100).
 * @param db       - A {@link Queryable} instance (defaults to the shared pool).
 * @returns Paginated result with bets, total count, and page metadata.
 */
export async function getBetsByMarketFromDb(
  marketId: number,
  page: number,
  limit: number,
  db: Queryable,
): Promise<PaginatedBets> {
  const offset = (page - 1) * limit;

  const [{ rows: bets }, { rows: countRows }] = await Promise.all([
    db.query<BetRow>(
      `SELECT market_id, bettor, net_amount, gross_amount, is_yes, claimed, created_at
         FROM bets
        WHERE market_id = $1
        ORDER BY created_at DESC, bettor DESC
        LIMIT $2 OFFSET $3`,
      [marketId, limit, offset],
    ),
    db.query<{ total: number }>(
      `SELECT COUNT(*)::INT AS total FROM bets WHERE market_id = $1`,
      [marketId],
    ),
  ]);

  const total = countRows[0]?.total ?? 0;
  const totalPages = Math.ceil(total / limit);

  return { bets, total, page, limit, totalPages };
}

export interface KeysetBetsResult {
  bets: BetRow[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  nextCursor?: string;
}

export async function getBetsByMarketKeyset(
  marketId: number,
  limit: number,
  cursor: string | undefined,
  db: Queryable,
): Promise<KeysetBetsResult> {
  const cursorPayload = cursor ? decodeCursor(cursor) : undefined;
  if (cursorPayload && (typeof cursorPayload.createdAt !== "string" || typeof cursorPayload.bettor !== "string")) {
    throw new RangeError("Invalid bet pagination cursor.");
  }

  const cursorSql = cursorPayload
    ? ` AND (created_at < $2 OR (created_at = $2 AND bettor < $3))`
    : "";
  const values: unknown[] = cursorPayload
    ? [marketId, cursorPayload.createdAt, cursorPayload.bettor, limit]
    : [marketId, limit];
  const limitPlaceholder = cursorPayload ? "$4" : "$2";
  const { rows: bets } = await db.query<BetRow>(
    `SELECT market_id, bettor, net_amount, gross_amount, is_yes, claimed, created_at
       FROM bets
      WHERE market_id = $1${cursorSql}
      ORDER BY created_at DESC, bettor DESC
      LIMIT ${limitPlaceholder}`,
    values,
  );
  const { rows: countRows } = await db.query<{ total: number }>(
    "SELECT COUNT(*)::INT AS total FROM bets WHERE market_id = $1",
    [marketId],
  );

  const last = bets[bets.length - 1];
  const nextCursor = bets.length === limit && last
    ? encodeCursor({
        createdAt: last.created_at instanceof Date ? last.created_at.toISOString() : String(last.created_at),
        bettor: last.bettor,
      })
    : undefined;

  return {
    bets,
    total: Number(countRows[0]?.total ?? 0),
    page: 1,
    limit,
    totalPages: Math.ceil(Number(countRows[0]?.total ?? 0) / limit),
    ...(nextCursor ? { nextCursor } : {}),
  };
}

/** Returns unresolved anomaly flags for the human-review queue. */
export async function getUnreviewedBetAnomalies(
  db: Queryable,
): Promise<BetAnomalyAlert[]> {
  const { rows } = await db.query<BetAnomalyAlert>(
    `SELECT market_id::TEXT AS market_id, window_start, bettor_count,
            recent_net_amount::TEXT AS recent_net_amount,
            same_side_share::TEXT AS same_side_share,
            reviewed_at, review_outcome, review_note
       FROM bet_anomaly_alerts
      WHERE reviewed_at IS NULL
      ORDER BY window_start DESC, market_id DESC`,
  );
  return rows;
}

/** Record a review disposition; alerts never affect market or bet state. */
export async function reviewBetAnomaly(
  db: Queryable,
  marketId: string,
  windowStart: Date,
  outcome: BetAnomalyReviewOutcome,
  note?: string,
): Promise<void> {
  const { rows } = await db.query<{ market_id: string }>(
    `UPDATE bet_anomaly_alerts
        SET reviewed_at = NOW(), review_outcome = $3, review_note = $4
      WHERE market_id = $1 AND window_start = $2 AND reviewed_at IS NULL
      RETURNING market_id::TEXT AS market_id`,
    [marketId, windowStart, outcome, note ?? null],
  );
  if (rows.length === 0) {
    throw new Error("Bet anomaly alert was not found or has already been reviewed");
  }
}

/**
 * Measures the false-positive rate among adjudicated alerts. Returns null
 * until at least one alert has been reviewed.
 */
export async function getBetAnomalyReviewMetrics(
  db: Queryable,
): Promise<BetAnomalyReviewMetrics> {
  const { rows } = await db.query<{
    flagged: number;
    reviewed: number;
    false_positives: number;
  }>(
    `SELECT COUNT(*)::INT AS flagged,
            COUNT(*) FILTER (
              WHERE review_outcome IN ('confirmed', 'false_positive')
            )::INT AS reviewed,
            COUNT(*) FILTER (WHERE review_outcome = 'false_positive')::INT AS false_positives
       FROM bet_anomaly_alerts`,
  );
  const metrics = rows[0];
  if (!metrics) {
    throw new Error("Failed to read bet anomaly review metrics");
  }
  return {
    flagged: metrics.flagged,
    reviewed: metrics.reviewed,
    falsePositives: metrics.false_positives,
    falsePositiveRate:
      metrics.reviewed === 0 ? null : metrics.false_positives / metrics.reviewed,
  };
}

/**
 * Fetches all bets placed by a specific bettor.
 *
 * @param pool    Database pool connection
 * @param address The Stellar public key (address) of the bettor
 * @returns Array of bets made by the given bettor
 */
export async function getBetsByBettor(
  pool: Pool,
  address: string,
): Promise<BetRow[]> {
  const query = `
    SELECT market_id, bettor, net_amount, gross_amount, is_yes, claimed, created_at
    FROM bets
    WHERE bettor = $1
    ORDER BY created_at DESC;
  `;

  const result = await pool.query<BetRow>(query, [address]);
  return result.rows;
}

/**
 * Fetch a page of bets placed by a specific bettor.
 */
export async function getBetsByBettorPaginated(
  pool: Pool,
  address: string,
  page: number,
  limit: number,
): Promise<PaginatedBets> {
  const offset = (page - 1) * limit;
  const [{ rows: bets }, { rows: countRows }] = await Promise.all([
    pool.query<BetRow>(
      `SELECT market_id, bettor, net_amount, gross_amount, is_yes, claimed, created_at
         FROM bets
        WHERE bettor = $1
        ORDER BY created_at DESC, market_id DESC
        LIMIT $2 OFFSET $3`,
      [address, limit, offset],
    ),
    pool.query<{ total: number }>(
      "SELECT COUNT(*)::INT AS total FROM bets WHERE bettor = $1",
      [address],
    ),
  ]);

  const total = Number(countRows[0]?.total ?? 0);
  return { bets, total, page, limit, totalPages: Math.ceil(total / limit) };
}

export async function getBetsByBettorKeyset(
  pool: Pool,
  address: string,
  limit: number,
  cursor?: string,
): Promise<PaginatedBets & { nextCursor?: string }> {
  const payload = cursor ? decodeCursor(cursor) : undefined;
  if (payload && (typeof payload.createdAt !== "string" || typeof payload.marketId !== "string")) {
    throw new RangeError("Invalid bet pagination cursor.");
  }
  const cursorSql = payload
    ? ` AND (created_at < $2 OR (created_at = $2 AND market_id::TEXT < $3))`
    : "";
  const values: unknown[] = payload
    ? [address, payload.createdAt, payload.marketId, limit]
    : [address, limit];
  const limitPlaceholder = payload ? "$4" : "$2";
  const [{ rows: bets }, { rows: countRows }] = await Promise.all([
    pool.query<BetRow>(
      `SELECT market_id, bettor, net_amount, gross_amount, is_yes, claimed, created_at
         FROM bets
        WHERE bettor = $1${cursorSql}
        ORDER BY created_at DESC, market_id DESC
        LIMIT ${limitPlaceholder}`,
      values,
    ),
    pool.query<{ total: number }>(
      "SELECT COUNT(*)::INT AS total FROM bets WHERE bettor = $1",
      [address],
    ),
  ]);
  const total = Number(countRows[0]?.total ?? 0);
  const last = bets[bets.length - 1];
  const nextCursor = bets.length === limit && last
    ? encodeCursor({
        createdAt: last.created_at instanceof Date ? last.created_at.toISOString() : String(last.created_at),
        marketId: String(last.market_id),
      })
    : undefined;
  return {
    bets,
    total,
    page: 1,
    limit,
    totalPages: Math.ceil(total / limit),
    ...(nextCursor ? { nextCursor } : {}),
  };
}

/**
 * Return all bets across every market, each tagged with its market id.
 * Useful for cross-cutting aggregations (stats, admin reports, etc.).
 */
export function getAllBets(): { marketId: number; bet: Bet }[] {
  const result: { marketId: number; bet: Bet }[] = [];
  for (const [marketId, bets] of store) {
    for (const bet of bets) {
      result.push({ marketId, bet });
    }
  }
  return result;
}

// ── Test helpers ──────────────────────────────────────────────────────────────

/** Seed bets for a market — for test use only. */
export function seedBets(marketId: number, bets: Bet[]): void {
  store.set(marketId, bets);
}

/** Clear all stored bets — for test isolation only. */
export function clearBets(): void {
  store.clear();
}

// ── Claimable positions (#1172) ───────────────────────────────────────────────

/** Why a position can be claimed. */
export type ClaimableKind =
  /** Resolved market, user on the winning side: XLM payout plus win rewards. */
  | "winnings"
  /** Resolved market, losing side (or no winners): points and tokens only. */
  | "rewards"
  /** Cancelled market: the gross stake is refundable. */
  | "refund";

export interface ClaimablePosition {
  market_id: string;
  question: string;
  kind: ClaimableKind;
  /** XLM the claim pays out, 7 decimal places. "0.0000000" for `rewards`. */
  amount: string;
  /** When the indexer recorded the resolution or cancellation. */
  resolved_at: Date | null;
}

/** Upper bound on positions returned; a user has one position per market. */
export const MAX_CLAIMABLE_POSITIONS = 500;

interface ClaimableRow {
  market_id: string;
  question: string;
  net_amount: string;
  gross_amount: string;
  is_yes: boolean;
  outcome: boolean | null;
  cancelled: boolean;
  total_yes: string;
  total_no: string;
  resolved_at: Date | null;
}

/**
 * Payout for a winning position, exactly as the contract computes it in
 * `winner_payout`: `net * total_pool / winning_side`, integer division in
 * stroops. Returns 0 when the winning side is empty (the pool was swept).
 */
export function winnerPayoutStroops(net: bigint, totalPool: bigint, winningSide: bigint): bigint {
  if (winningSide <= 0n) return 0n;
  return (net * totalPool) / winningSide;
}

/** Classify one row and price it with the contract's rules. */
export function toClaimablePosition(row: ClaimableRow): ClaimablePosition {
  const base = { market_id: String(row.market_id), question: row.question, resolved_at: row.resolved_at };

  if (row.cancelled) {
    // cancel_refund returns the gross stake (fees included).
    return { ...base, kind: "refund", amount: stroopsToXlm(xlmToStroops(row.gross_amount)) };
  }

  const yes = xlmToStroops(row.total_yes);
  const no = xlmToStroops(row.total_no);
  const winningSide = row.outcome ? yes : no;
  const isWinner = row.outcome !== null && row.is_yes === row.outcome;

  if (isWinner && winningSide > 0n) {
    const payout = winnerPayoutStroops(xlmToStroops(row.net_amount), yes + no, winningSide);
    return { ...base, kind: "winnings", amount: stroopsToXlm(payout) };
  }
  return { ...base, kind: "rewards", amount: stroopsToXlm(0n) };
}

/**
 * Positions a user can still claim: their unclaimed bets on resolved markets,
 * and their stakes on cancelled markets. A position drops out as soon as the
 * indexer marks the bet `claimed`.
 *
 * Newest resolution first. The resolution time comes from the indexed
 * `market_resolved` / `market_cancelled` event, falling back to the market's
 * `updated_at` once that event has been archived.
 */
export async function getClaimableBets(
  db: Queryable,
  bettor: string,
): Promise<ClaimablePosition[]> {
  const { rows } = await db.query<ClaimableRow>(
    `SELECT b.market_id::text AS market_id,
            m.question,
            b.net_amount,
            b.gross_amount,
            b.is_yes,
            m.outcome,
            m.cancelled,
            m.total_yes,
            m.total_no,
            COALESCE(settled.created_at, m.updated_at) AS resolved_at
       FROM bets b
       JOIN markets m ON m.id = b.market_id
       LEFT JOIN LATERAL (
         SELECT e.created_at
           FROM events e
          WHERE e.market_id = m.id
            AND e.event_type IN ('market_resolved', 'market_cancelled')
          ORDER BY e.ledger_seq DESC
          LIMIT 1
       ) settled ON TRUE
      WHERE b.bettor = $1
        AND b.claimed = FALSE
        AND (m.resolved = TRUE OR m.cancelled = TRUE)
      ORDER BY resolved_at DESC NULLS LAST, b.market_id DESC
      LIMIT $2`,
    [bettor, MAX_CLAIMABLE_POSITIONS],
  );
  return rows.map(toClaimablePosition);
}
