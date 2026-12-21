import { MARKET_CONTRACT_ID } from "@/config/network";
import { buildAndSendTx } from "@/services/soroban";
import * as cache from "@/services/cache";
import { xlmToStroops } from "@/utils/stroops";
import type { MarketCategory, TransactionResult } from "@/types";
import { addressVal, boolVal, categoryVal, i128Val, stringVal, u64Val } from "./args";
import {
  CACHE_BET,
  CACHE_BETTORS,
  CACHE_FEES,
  CACHE_MARKET,
  CACHE_MARKETS,
} from "./keys";

// ── Write functions ───────────────────────────────────────────────────────────

export async function createMarket(
  publicKey: string,
  question: string,
  imageUrl: string,
  category: MarketCategory,
  durationSecs: number,
  signTransaction: (txXdr: string) => Promise<string>
): Promise<TransactionResult> {
  const result = await buildAndSendTx(
    publicKey,
    MARKET_CONTRACT_ID,
    "create_market",
    [
      addressVal(publicKey),
      stringVal(question),
      stringVal(imageUrl),
      categoryVal(category),
      u64Val(durationSecs),
    ],
    signTransaction
  );

  if (result.success) {
    cache.invalidate(CACHE_MARKETS);
  }
  return result;
}

export async function placeBet(
  publicKey: string,
  marketId: number,
  isYes: boolean,
  amount: number | string,
  signTransaction: (txXdr: string) => Promise<string>,
  onSubmitted?: (hash: string) => void
): Promise<TransactionResult> {
  const result = await buildAndSendTx(
    publicKey,
    MARKET_CONTRACT_ID,
    "place_bet",
    [
      addressVal(publicKey),
      u64Val(marketId),
      boolVal(isYes),
      i128Val(xlmToStroops(amount)),
    ],
    signTransaction,
    onSubmitted
  );

  if (result.success) {
    cache.invalidateAfterBet(marketId, publicKey);
  }
  return result;
}

export async function resolveMarket(
  publicKey: string,
  marketId: number,
  outcome: boolean,
  signTransaction: (txXdr: string) => Promise<string>
): Promise<TransactionResult> {
  const result = await buildAndSendTx(
    publicKey,
    MARKET_CONTRACT_ID,
    "resolve_market",
    [addressVal(publicKey), u64Val(marketId), boolVal(outcome)],
    signTransaction
  );

  if (result.success) {
    cache.invalidate(CACHE_MARKETS);
    cache.invalidate(CACHE_MARKET(marketId));
  }
  return result;
}

export async function cancelMarket(
  publicKey: string,
  marketId: number,
  signTransaction: (txXdr: string) => Promise<string>
): Promise<TransactionResult> {
  const result = await buildAndSendTx(
    publicKey,
    MARKET_CONTRACT_ID,
    "cancel_market",
    [addressVal(publicKey), u64Val(marketId)],
    signTransaction
  );

  if (result.success) {
    cache.invalidate(CACHE_MARKETS);
    cache.invalidate(CACHE_MARKET(marketId));
    cache.invalidate(CACHE_BETTORS(marketId));
    cache.invalidate(CACHE_FEES);
  }
  return result;
}

/**
 * Pull a cancel refund for the connected user on a cancelled market.
 * This is the new O(1) per-user refund — replaces the old O(n) admin cancel flow.
 */
export async function cancelRefund(
  publicKey: string,
  marketId: number,
  signTransaction: (txXdr: string) => Promise<string>
): Promise<TransactionResult> {
  const result = await buildAndSendTx(
    publicKey,
    MARKET_CONTRACT_ID,
    "cancel_refund",
    [addressVal(publicKey), u64Val(marketId)],
    signTransaction
  );

  if (result.success) {
    cache.invalidate(CACHE_MARKET(marketId));
    cache.invalidate(CACHE_BET(marketId, publicKey));
    cache.invalidate(`xlm_balance_${publicKey}`);
  }
  return result;
}

export async function claim(
  publicKey: string,
  marketId: number,
  signTransaction: (txXdr: string) => Promise<string>
): Promise<TransactionResult> {
  const result = await buildAndSendTx(
    publicKey,
    MARKET_CONTRACT_ID,
    "claim",
    [addressVal(publicKey), u64Val(marketId)],
    signTransaction
  );

  if (result.success) {
    cache.invalidateAfterClaim(marketId, publicKey);
  }
  return result;
}

export async function withdrawFees(
  callerPublicKey: string,
  recipientAddress: string,
  signTransaction: (txXdr: string) => Promise<string>
): Promise<TransactionResult> {
  const result = await buildAndSendTx(
    callerPublicKey,
    MARKET_CONTRACT_ID,
    "withdraw_fees",
    [addressVal(callerPublicKey), addressVal(recipientAddress)],
    signTransaction
  );

  if (result.success) {
    cache.invalidate(CACHE_FEES);
  }
  return result;
}

export async function addResolver(
  adminPublicKey: string,
  resolverAddress: string,
  signTransaction: (txXdr: string) => Promise<string>
): Promise<TransactionResult> {
  return buildAndSendTx(
    adminPublicKey,
    MARKET_CONTRACT_ID,
    "add_resolver",
    [addressVal(adminPublicKey), addressVal(resolverAddress)],
    signTransaction
  );
}

export async function removeResolver(
  adminPublicKey: string,
  resolverAddress: string,
  signTransaction: (txXdr: string) => Promise<string>
): Promise<TransactionResult> {
  return buildAndSendTx(
    adminPublicKey,
    MARKET_CONTRACT_ID,
    "remove_resolver",
    [addressVal(adminPublicKey), addressVal(resolverAddress)],
    signTransaction
  );
}

export async function addFeeRecipient(
  adminPublicKey: string,
  recipientAddress: string,
  signTransaction: (txXdr: string) => Promise<string>
): Promise<TransactionResult> {
  return buildAndSendTx(
    adminPublicKey,
    MARKET_CONTRACT_ID,
    "add_fee_recipient",
    [addressVal(adminPublicKey), addressVal(recipientAddress)],
    signTransaction
  );
}
