"use client";

import React, { useState } from "react";
import { useWallet } from "@/hooks/useWallet";
import { useAdminTx } from "@/hooks/useAdminTx";
import { withdrawFees } from "@/services/market";
import { FiDownload } from "react-icons/fi";
import Spinner from "@/components/ui/Spinner";
import TxProgress from "@/components/ui/TxProgress";

interface WithdrawFeesCardProps {
  accumulatedFees: number;
  onWithdrawn: () => void;
}

export default function WithdrawFeesCard({ accumulatedFees, onWithdrawn }: WithdrawFeesCardProps) {
  const { publicKey, signTransaction } = useWallet();
  const [recipientAddress, setRecipientAddress] = useState("");
  const { stage, error, busy, run } = useAdminTx("Withdraw failed");

  const handleWithdraw = () => {
    if (!publicKey) return;
    const to = recipientAddress.trim() || publicKey;
    run(
      () => withdrawFees(publicKey, to, signTransaction),
      () => {
        setRecipientAddress("");
        onWithdrawn();
      }
    );
  };

  return (
    <div className="card">
      <h3 className="font-heading font-semibold text-base mb-4 flex items-center gap-2">
        <FiDownload className="w-4 h-4 text-amber-400" />
        Withdraw Fees
      </h3>
      <div className="space-y-3">
        <div>
          <label className="text-xs text-slate-500 mb-1 block">Send fees to (leave blank to send to yourself)</label>
          <input
            type="text"
            placeholder={publicKey || "G... recipient address"}
            value={recipientAddress}
            onChange={(e) => setRecipientAddress(e.target.value)}
            className="w-full px-3 py-2.5 rounded-xl bg-surface-hover border border-surface-border text-white text-sm focus:outline-none focus:ring-2 focus:ring-primary-500/50"
          />
        </div>
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm text-slate-400">Available</p>
            <p className="text-xl font-heading font-bold text-amber-400">{accumulatedFees.toFixed(4)} XLM</p>
          </div>
          <button
            onClick={handleWithdraw}
            disabled={busy || accumulatedFees === 0 || !publicKey}
            className="btn-primary flex items-center gap-2 disabled:opacity-50"
          >
            {busy ? <Spinner size="sm" /> : <FiDownload className="w-4 h-4" />}
            Withdraw
          </button>
        </div>
        {stage !== "idle" && <TxProgress step={stage} />}
        {error && <p className="text-xs text-accent-red">{error}</p>}
        {stage === "confirmed" && <p className="text-xs text-accent-green">Fees withdrawn!</p>}
      </div>
    </div>
  );
}
