import { useCallback, useRef, useState } from "react";
import type { TxStage } from "@/hooks/useClaim";
import type { TransactionResult } from "@/types";

/** Lifecycle of one admin transaction, allowing only one in flight at a time. */
export function useAdminTx(failureMessage = "Failed") {
  const [stage, setStage] = useState<TxStage>("idle");
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const run = useCallback(
    async (send: () => Promise<TransactionResult>, onSuccess: () => void) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setStage("signing");
      setError(null);
      try {
        const result = await send();
        if (result.success) {
          setStage("confirmed");
          onSuccess();
          setTimeout(() => setStage("idle"), 3000);
        } else {
          setStage("failed");
          setError(result.error || failureMessage);
        }
      } catch (err) {
        setStage("failed");
        setError(err instanceof Error ? err.message : "Unknown error");
      } finally {
        busyRef.current = false;
      }
    },
    [failureMessage]
  );

  return { stage, error, busy: stage === "signing", run };
}
