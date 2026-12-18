import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { MarketCategory } from "@/types";

// ── ScVal argument builders for market contract calls ────────────────────────

export function addressVal(addr: string): xdr.ScVal {
  return new Address(addr).toScVal();
}

/** u64 — use BigInt to avoid JS number precision loss above 2^53 */
export function u64Val(n: number | bigint): xdr.ScVal {
  return nativeToScVal(BigInt(n), { type: "u64" });
}

/** i128 — use BigInt to avoid precision loss */
export function i128Val(n: bigint): xdr.ScVal {
  return nativeToScVal(n, { type: "i128" });
}

export function boolVal(b: boolean): xdr.ScVal {
  return nativeToScVal(b);
}

export function stringVal(s: string): xdr.ScVal {
  return nativeToScVal(s, { type: "string" });
}

/**
 * Build an ScVal for the Category enum variant.
 *
 * A Soroban `#[contracttype]` UNIT enum variant is encoded as:
 *   scvVec([ scvSymbol("Crypto") ])   →   ["Crypto"]
 *
 * NOT as a map. Using scvMap ({ "Crypto": null }) causes the contract's
 * Category deserializer to trap with "UnreachableCodeReached" / WasmVm
 * InvalidAction. Verified on mainnet: the vec-symbol form is the only one
 * create_market accepts.
 */
export function categoryVal(cat: MarketCategory): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(cat)]);
}
