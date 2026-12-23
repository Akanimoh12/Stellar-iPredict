/**
 * Indexer checkpoint persistence
 * Stores the last processed ledger sequence so the indexer can resume
 * where it left off after a restart.
 *
 * Mirrors the polling loop described in docs/ORACLE_AND_BACKEND.md:
 *   let lastLedger = await getCheckpoint();
 *   while (true) {
 *     lastLedger = await indexEvents(lastLedger);
 *     await saveCheckpoint(lastLedger);
 *   }
 */

import type { Pool } from "pg";
import { query } from "./pool.js";

// ── Row Shapes ──────────────────────────────────────────────────────────────

/** Row shape of the checkpoints table used by the indexer. */
export interface CheckpointRow {
  /** Singleton row identifier (always 0 for now). */
  id: number;
  /** Last successfully indexed Stellar ledger sequence. */
  last_ledger_seq: number;
  /** When the checkpoint was last written. */
  updated_at: Date;
}

/** Return shape of {@link getCheckpoint}. */
export interface Checkpoint {
  /** Last processed ledger sequence, or null if no checkpoint exists yet. */
  lastLedgerSeq: number | null;
  /** When the checkpoint was last updated, or null if none exists. */
  updatedAt: Date | null;
}

export interface IndexerLag {
  checkpointLedger: number | null;
  latestRpcLedger: number | null;
  lagLedgers: number | null;
  degraded: boolean;
}

const CHECKPOINT_ID = 0;

// ── Queries ────────────────────────────────────────────────────────────────

/**
 * Returns the last ledger sequence that was successfully indexed,
 * or null when no checkpoint has been saved yet (fresh database).
 */
export async function getCheckpoint(): Promise<Checkpoint> {
  const result = await query<CheckpointRow>(
    "SELECT id, last_ledger_seq, updated_at FROM checkpoints WHERE id = $1",
    [CHECKPOINT_ID],
  );

  const row = result.rows[0];
  return {
    lastLedgerSeq: row ? row.last_ledger_seq : null,
    updatedAt: row ? row.updated_at : null,
  };
}

export async function getCheckpointFromPool(pool: Pick<Pool, "query">): Promise<Checkpoint> {
  const result = await pool.query<CheckpointRow>(
    "SELECT id, last_ledger_seq, updated_at FROM checkpoints WHERE id = $1",
    [CHECKPOINT_ID],
  );
  const row = result.rows[0];
  return {
    lastLedgerSeq: row ? row.last_ledger_seq : null,
    updatedAt: row ? row.updated_at : null,
  };
}

export interface CachedCheckpointReader {
  (): Promise<Checkpoint>;
}

/**
 * Creates a short-lived checkpoint reader shared by all requests.
 * Concurrent reads during a miss share one query, and cache hits perform no DB query.
 */
export function createCachedCheckpointReader(
  pool: Pick<Pool, "query">,
  ttlMs = 5_000,
): CachedCheckpointReader {
  let cached: Checkpoint | null = null;
  let expiresAt = 0;
  let inflight: Promise<Checkpoint> | null = null;

  return () => {
    const now = Date.now();
    if (cached !== null && now < expiresAt) return Promise.resolve(cached);
    if (inflight) return inflight;

    inflight = getCheckpointFromPool(pool)
      .then((checkpoint) => {
        cached = checkpoint;
        expiresAt = Date.now() + ttlMs;
        return checkpoint;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}

/**
 * Persists the given ledger sequence as the indexer's resume point.
 * Uses an upsert so the first write inserts the singleton row and
 * subsequent writes update it.
 */
export async function saveCheckpoint(ledger: number): Promise<void> {
  await query<CheckpointRow>(
    `INSERT INTO checkpoints (id, last_ledger_seq, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (id) DO UPDATE
     SET last_ledger_seq = EXCLUDED.last_ledger_seq,
         updated_at = NOW()`,
    [CHECKPOINT_ID, ledger],
  );
}

/** Fetch the RPC's latest ledger sequence. */
export async function getLatestRpcLedger(
  rpcUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const response = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`RPC returned HTTP ${response.status}`);
  const body = await response.json() as {
    result?: { sequence?: number };
  };
  if (!Number.isSafeInteger(body.result?.sequence) || body.result!.sequence! < 0) {
    throw new Error("RPC returned an invalid latest ledger");
  }
  return body.result!.sequence!;
}

export function evaluateIndexerLag(
  checkpointLedger: number | null,
  latestRpcLedger: number | null,
  thresholdLedgers: number,
): IndexerLag {
  if (checkpointLedger === null || latestRpcLedger === null) {
    return {
      checkpointLedger,
      latestRpcLedger,
      lagLedgers: null,
      degraded: true,
    };
  }
  const lagLedgers = Math.max(0, latestRpcLedger - checkpointLedger);
  return {
    checkpointLedger,
    latestRpcLedger,
    lagLedgers,
    degraded: lagLedgers > thresholdLedgers,
  };
}
