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

const DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;

/**
 * Convert an XLM amount to integer stroops, rounding half-up to the nearest
 * stroop — using string/bigint decimal shifting, never float multiplication.
 *
 * `xlm * STROOPS_PER_XLM_NUMBER` (the old approach) rounds the product to the
 * nearest representable `double`, which silently produces an off-by-one
 * stroop for plenty of ordinary amounts once the whole-XLM part has enough
 * digits to eat into the ~15-17 significant digits a `double` can hold.
 *
 * Pass the original decimal string when you have it (e.g. straight from a
 * form field) — a `number` has already lost any precision beyond what
 * `Number.prototype.toString()` can round-trip.
 */
export function xlmToStroops(xlm: number | string): bigint {
  const str = typeof xlm === "number" ? xlm.toString() : xlm.trim();
  const match = DECIMAL_RE.exec(str);
  if (!match) {
    throw new RangeError(`Invalid XLM amount: "${str}"`);
  }

  const [, wholeStr, fracStr = ""] = match;
  const whole = BigInt(wholeStr);
  const fracKept = fracStr.slice(0, 7).padEnd(7, "0");
  let stroops = whole * STROOPS_PER_XLM + BigInt(fracKept);

  // Round half-up based on the first discarded digit, if any.
  const roundDigit = fracStr[7];
  if (roundDigit !== undefined && roundDigit >= "5") {
    stroops += 1n;
  }

  return stroops;
}
