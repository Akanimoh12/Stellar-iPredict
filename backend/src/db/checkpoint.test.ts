import { describe, it, expect, vi, beforeEach } from "vitest";
import { evaluateIndexerLag, getCheckpoint, saveCheckpoint } from "./checkpoint.js";
import { query } from "./pool.js";

vi.mock("./pool.js", () => ({
  query: vi.fn(),
}));

describe("getCheckpoint", () => {
  beforeEach(() => {
    vi.mocked(query).mockReset();
  });

  it("returns the stored ledger sequence on the happy path", async () => {
    vi.mocked(query).mockResolvedValue({
      rows: [{ id: 0, last_ledger_seq: 12345, updated_at: new Date() }],
      rowCount: 1,
    } as never);

    const result = await getCheckpoint();

    expect(result.lastLedgerSeq).toBe(12345);
    expect(result.updatedAt).toBeInstanceOf(Date);
    expect(query).toHaveBeenCalledWith(
      "SELECT id, last_ledger_seq, updated_at FROM checkpoints WHERE id = $1",
      [0],
    );
  });

  it("returns null when no checkpoint row exists yet", async () => {
    vi.mocked(query).mockResolvedValue({ rows: [], rowCount: 0 } as never);

    const result = await getCheckpoint();

    expect(result).toEqual({ lastLedgerSeq: null, updatedAt: null });
  });
});

describe("saveCheckpoint", () => {
  beforeEach(() => {
    vi.mocked(query).mockReset();
  });

  it("upserts the ledger sequence using parameterized values", async () => {
    vi.mocked(query).mockResolvedValue({ rows: [], rowCount: 1 } as never);

    await saveCheckpoint(54321);

    expect(query).toHaveBeenCalledTimes(1);
    const [text, params] = vi.mocked(query).mock.calls[0];
    expect(text).toContain("INSERT INTO checkpoints");
    expect(text).toContain("ON CONFLICT (id) DO UPDATE");
    expect(params).toEqual([0, 54321]);
  });
});

describe("evaluateIndexerLag", () => {
  it("reports a stale checkpoint as degraded", () => {
    expect(evaluateIndexerLag(900, 1100, 100)).toEqual({
      checkpointLedger: 900,
      latestRpcLedger: 1100,
      lagLedgers: 200,
      degraded: true,
    });
  });

  it("uses the configurable threshold", () => {
    expect(evaluateIndexerLag(990, 1100, 110).degraded).toBe(false);
    expect(evaluateIndexerLag(990, 1100, 109).degraded).toBe(true);
  });
});
