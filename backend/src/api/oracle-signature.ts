import { Keypair } from "@stellar/stellar-sdk";
import { z } from "zod";
import { normalizeOutcome, CANONICAL_OUTCOMES } from "../db/oracle.js";
/**
 * Values that make up the exact canonical message a provider signs.
 *
 * Field order, separators and stringification are part of the protocol: a
 * signer must reproduce this byte-for-byte or verification fails intermittently.
 * Bound/user data beyond these fields is never part of the message nor the
 * logs â€” see the canonical format note below.
 */
export interface OracleVerificationInput {
  marketId: number;
  outcome: string;
  provider: string;
  /** Unix timestamp in seconds, as carried in the request body (0 when absent). */
  timestamp?: number;
  /** Opaque nonce from the request body (empty when absent). */
  nonce?: string;
}

/**
 * Build the canonical, deterministic message a provider signs.
 *
 * Format (each line on its own, LF-separated, no trailing newline):
 *
 * ```
 * ipredict-oracle-submit
 * market_id:<marketId>
 * outcome:<outcome>
 * provider:<provider>
 * timestamp:<timestamp>
 * nonce:<nonce>
 * ```
 *
 * Missing `timestamp`/`nonce` serialise as `0` / empty string so the message
 * is still deterministic â€” a signer uses the exact same values it put in the
 * request body. Do not reorder fields or change stringification; that would
 * break every existing signature.
 */
export function buildCanonicalOracleMessage(
  input: OracleVerificationInput,
): string {
  const timestamp = input.timestamp ?? 0;
  const nonce = input.nonce ?? "";
  return [
    "ipredict-oracle-submit",
    `market_id:${input.marketId}`,
    `outcome:${input.outcome}`,
    `provider:${input.provider}`,
    `timestamp:${timestamp}`,
    `nonce:${nonce}`,
  ].join("\n");
}

export const outcomeSchema = z
  .union([z.string(), z.boolean()])
  .transform((raw, ctx): "YES" | "NO" => {
    const normalized = normalizeOutcome(raw);
    if (normalized === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `outcome must be one of ${CANONICAL_OUTCOMES.join(
          ", ",
        )} (accepts yes/no, true/false, y/n, 1/0 â€” case-insensitive)`,
      });
      return z.NEVER;
    }
    return normalized;
  });

/**
 * Verify that the signature over the canonical oracle message matches the provider key.
 */
export function verifyOracleSubmissionSignature(
  input: OracleVerificationInput,
  signature: string,
): boolean {
  if (!signature) {
    return false;
  }
  const message = buildCanonicalOracleMessage(input);
  try {
    return Keypair.fromPublicKey(input.provider).verify(
      Buffer.from(message, "utf8"),
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

/** Sign the canonical message with a provider keypair (helper for tests/docs/clients). */
export function signOracleMessage(
  input: OracleVerificationInput,
  kp: Keypair,
): string {
  const message = buildCanonicalOracleMessage(input);
  return kp.sign(Buffer.from(message, "utf8")).toString("base64");
}
