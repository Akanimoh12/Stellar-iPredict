// ── Stroop ↔ XLM conversion (single source of truth) ─────────────────────────
//
// 1 XLM = 10^7 stroops (Stellar's 7-decimal fixed-point amount).
// On-chain amounts are integers in stroops and must stay `bigint` until the
// final display conversion; `Number` is only safe up to 2^53 − 1.

export const STROOPS_PER_XLM = 10_000_000n;

/** Same scale as `STROOPS_PER_XLM`, for call sites that hold a JS number. */
const STROOPS_PER_XLM_NUMBER = Number(STROOPS_PER_XLM);

/**
 * Convert stroops to an XLM number for display.
 * Lossy above 2^53 stroops; use `formatXLM` for exact text output.
 * O(1) time, O(1) space.
 */
export function stroopsToXlm(stroops: bigint | number): number {
  return Number(stroops) / STROOPS_PER_XLM_NUMBER;
}

/**
 * Convert an XLM amount to integer stroops, rounding to the nearest stroop.
 * O(1) time, O(1) space.
 */
export function xlmToStroops(xlm: number): bigint {
  return BigInt(Math.round(xlm * STROOPS_PER_XLM_NUMBER));
}
