"use client";

import React, { useState } from "react";
import { useWallet } from "@/hooks/useWallet";
import { useAdminTx } from "@/hooks/useAdminTx";
import { addResolver, removeResolver } from "@/services/market";
import { FiUserPlus, FiUserMinus, FiUsers } from "react-icons/fi";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import Spinner from "@/components/ui/Spinner";
import TxProgress from "@/components/ui/TxProgress";

export default function ResolverManagement() {
  const { publicKey, signTransaction } = useWallet();
  const [resolverAddress, setResolverAddress] = useState("");
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null);
  // Add and remove share one lock: only one resolver transaction may be in flight.
  const { stage, error, busy, run } = useAdminTx();

  const submit = (action: typeof addResolver, address: string) => {
    if (!publicKey || !address) return;
    run(
      () => action(publicKey, address, signTransaction),
      () => setResolverAddress("")
    );
  };

  const handleAddResolver = () => submit(addResolver, resolverAddress.trim());

  const handleRemoveResolver = () => {
    setPendingRemoval(null);
    if (pendingRemoval) submit(removeResolver, pendingRemoval);
  };

  return (
    <div className="card">
      <h3 className="font-heading font-semibold text-base mb-4 flex items-center gap-2">
        <FiUsers className="w-4 h-4 text-primary-400" />
        Resolver Management
      </h3>
      <p className="text-xs text-slate-500 mb-3">
        Resolvers can call resolve_market without being admin. Useful for trusted team members or automated bots.
      </p>
      <div className="space-y-3">
        <input
          type="text"
          placeholder="G... resolver public key"
          value={resolverAddress}
          onChange={(e) => setResolverAddress(e.target.value)}
          className="w-full px-3 py-2.5 rounded-xl bg-surface-hover border border-surface-border text-white text-sm focus:outline-none focus:ring-2 focus:ring-primary-500/50"
        />
        <div className="flex gap-2">
          <button
            onClick={handleAddResolver}
            disabled={busy || !resolverAddress.trim() || !publicKey}
            className="flex-1 flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl bg-accent-green/10 border border-accent-green/20 text-accent-green text-sm font-medium hover:bg-accent-green/20 disabled:opacity-50 transition-colors"
          >
            {busy ? <Spinner size="sm" /> : <FiUserPlus className="w-4 h-4" />}
            Add Resolver
          </button>
          <button
            onClick={() => setPendingRemoval(resolverAddress.trim())}
            disabled={busy || !resolverAddress.trim() || !publicKey}
            className="flex-1 flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl bg-accent-red/10 border border-accent-red/20 text-accent-red text-sm font-medium hover:bg-accent-red/20 disabled:opacity-50 transition-colors"
          >
            {busy ? <Spinner size="sm" /> : <FiUserMinus className="w-4 h-4" />}
            Remove Resolver
          </button>
        </div>
        {stage !== "idle" && <TxProgress step={stage} />}
        {error && <p className="text-xs text-accent-red">{error}</p>}
        {stage === "confirmed" && <p className="text-xs text-accent-green">Done!</p>}
      </div>
      {pendingRemoval && (
        <ConfirmDialog
          title="Remove resolver?"
          message={<>{pendingRemoval} will no longer be able to resolve markets.</>}
          confirmLabel="Remove resolver"
          cancelLabel="Keep resolver"
          onConfirm={handleRemoveResolver}
          onCancel={() => setPendingRemoval(null)}
        />
      )}
    </div>
  );
}
