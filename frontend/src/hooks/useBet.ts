"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { placeBet } from "@/services/market";
import { resumeTransaction } from "@/services/soroban";
import { invalidateAfterBet } from "@/services/cache";
import { useWallet } from "@/hooks/useWallet";
import { createLogger } from "@/utils/logger";
import type { TransactionResult, AppError } from "@/types";

const log = createLogger("useBet");

export type TxStage =
  | "idle"
  | "building"
  | "signing"
  | "submitting"
  | "confirmed"
  | "failed";

const PENDING_BET_STORAGE_KEY = "ipredict.pending-bet.v1";

interface PendingBet {
  hash: string;
  marketId: number;
  publicKey: string;
}

function savePendingBet(pending: PendingBet): void {
  try {
    window.localStorage.setItem(PENDING_BET_STORAGE_KEY, JSON.stringify(pending));
  } catch {
    // Local storage can be unavailable in private browsing; confirmation still works.
  }
}

function getPendingBet(publicKey: string): PendingBet | null {
  try {
    const raw = window.localStorage.getItem(PENDING_BET_STORAGE_KEY);
    if (!raw) return null;
    const pending: unknown = JSON.parse(raw);
    if (
      typeof pending === "object" && pending !== null &&
      "hash" in pending && typeof pending.hash === "string" &&
      "marketId" in pending && typeof pending.marketId === "number" &&
      "publicKey" in pending && pending.publicKey === publicKey
    ) {
      return pending as PendingBet;
    }
  } catch {
    // Corrupt storage should never prevent a user from placing a bet.
  }
  return null;
}

function clearPendingBet(): void {
  try {
    window.localStorage.removeItem(PENDING_BET_STORAGE_KEY);
  } catch {
    // Best effort only.
  }
}

interface UseBetResult {
  submit: (
    marketId: number,
    isYes: boolean,
    amount: number | string
  ) => Promise<void>;
  result: TransactionResult | null;
  loading: boolean;
  stage: TxStage;
  error: string | null;
  reset: () => void;
}

export function useBet(): UseBetResult {
  const { publicKey, signTransaction } = useWallet();
  const [result, setResult] = useState<TransactionResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [stage, setStage] = useState<TxStage>("idle");
  const [error, setError] = useState<string | null>(null);
  // State updates are asynchronous: a second click before React re-renders
  // would otherwise open a second wallet signing request for the same bet.
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (!publicKey) return;
    const pending = getPendingBet(publicKey);
    if (!pending) return;

    let active = true;
    setLoading(true);
    setStage("submitting");
    void resumeTransaction(pending.hash)
      .then((txResult) => {
        if (!active) return;
        if (txResult.success) {
          setStage("confirmed");
          setResult(txResult);
          invalidateAfterBet(pending.marketId, publicKey);
        } else {
          setStage("failed");
          setResult(txResult);
          setError(txResult.error || "Transaction failed");
        }
        clearPendingBet();
      })
      .catch((recoveryError) => {
        if (!active) return;
        setStage("failed");
        setError(recoveryError instanceof Error ? recoveryError.message : "Could not resume transaction confirmation");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => { active = false; };
  }, [publicKey]);

  const submit = useCallback(
    async (marketId: number, isYes: boolean, amount: number | string) => {
      if (inFlightRef.current) return;
      if (!publicKey) {
        setError("Wallet not connected");
        return;
      }

      inFlightRef.current = true;
      setLoading(true);
      setError(null);
      setResult(null);
      setStage("building");

      try {
        setStage("signing");

        const txResult = await placeBet(
          publicKey,
          marketId,
          isYes,
          amount,
          signTransaction,
          (hash) => savePendingBet({ hash, marketId, publicKey })
        );

        setStage("submitting");

        if (txResult.success) {
          setStage("confirmed");
          setResult(txResult);
          invalidateAfterBet(marketId, publicKey);
          clearPendingBet();
        } else if (txResult.status === "pending") {
          setStage("submitting");
          setError(txResult.error || "Transaction confirmation is pending");
          setResult(txResult);
        } else {
          setStage("failed");
          setError(txResult.error || "Transaction failed");
          setResult(txResult);
          if (txResult.hash) clearPendingBet();
        }
      } catch (err) {
        setStage("failed");
        log.error("bet failed", { marketId, err });
        let message: string;
        if (isAppError(err)) {
          // Show details if available for more useful debugging
          message = err.details && err.details !== err.message
            ? `${err.message} — ${err.details}`
            : err.message;
        } else if (err instanceof Error) {
          message = err.message;
        } else {
          message = String(err) || "Unknown error";
        }
        setError(message);
      } finally {
        inFlightRef.current = false;
        setLoading(false);
      }
    },
    [publicKey, signTransaction]
  );

  const reset = useCallback(() => {
    setResult(null);
    setError(null);
    setStage("idle");
  }, []);

  return { submit, result, loading, stage, error, reset };
}

function isAppError(err: unknown): err is AppError {
  return (
    typeof err === "object" &&
    err !== null &&
    "type" in err &&
    "message" in err
  );
}
