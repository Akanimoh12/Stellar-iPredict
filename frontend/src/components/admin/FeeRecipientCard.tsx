"use client";

import React, { useState } from "react";
import { useWallet } from "@/hooks/useWallet";
import { useAdminTx } from "@/hooks/useAdminTx";
import { addFeeRecipient } from "@/services/market";
import { FiDollarSign, FiUserPlus } from "react-icons/fi";
import Spinner from "@/components/ui/Spinner";
import TxProgress from "@/components/ui/TxProgress";

export default function FeeRecipientCard() {
  const { publicKey, signTransaction } = useWallet();
  const [feeRecipientAddress, setFeeRecipientAddress] = useState("");
  const { stage, error, busy, run } = useAdminTx();

  const handleAddFeeRecipient = () => {
    const address = feeRecipientAddress.trim();
    if (!publicKey || !address) return;
    run(
      () => addFeeRecipient(publicKey, address, signTransaction),
      () => setFeeRecipientAddress("")
    );
  };

  return (
    <div className="card">
      <h3 className="font-heading font-semibold text-base mb-4 flex items-center gap-2">
        <FiDollarSign className="w-4 h-4 text-amber-400" />
        Fee Recipients
      </h3>
      <p className="text-xs text-slate-500 mb-3">
        Fee recipients can call withdraw_fees without being admin.
      </p>
      <div className="space-y-3">
        <input
          type="text"
          placeholder="G... fee recipient public key"
          value={feeRecipientAddress}
          onChange={(e) => setFeeRecipientAddress(e.target.value)}
          className="w-full px-3 py-2.5 rounded-xl bg-surface-hover border border-surface-border text-white text-sm focus:outline-none focus:ring-2 focus:ring-primary-500/50"
        />
        <button
          onClick={handleAddFeeRecipient}
          disabled={busy || !feeRecipientAddress.trim() || !publicKey}
          className="w-full flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl bg-primary-600/15 border border-primary-600/30 text-primary-400 text-sm font-medium hover:bg-primary-600/25 disabled:opacity-50 transition-colors"
        >
          {busy ? <Spinner size="sm" /> : <FiUserPlus className="w-4 h-4" />}
          Add Fee Recipient
        </button>
        {stage !== "idle" && <TxProgress step={stage} />}
        {error && <p className="text-xs text-accent-red">{error}</p>}
        {stage === "confirmed" && <p className="text-xs text-accent-green">Fee recipient added!</p>}
      </div>
    </div>
  );
}
