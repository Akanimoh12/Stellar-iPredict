"use client";

import React from "react";
import { FiCheck, FiX } from "react-icons/fi";
import Spinner from "./Spinner";
import { NETWORK } from "@/config/network";
import { t } from "@/i18n";

type TxStep = "building" | "signing" | "submitting" | "confirmed" | "failed";

interface TxProgressProps {
  step: TxStep;
  hash?: string;
}

function explorerUrl(hash: string): string {
  const network = NETWORK.name === "testnet" ? "testnet" : "public";
  return `https://stellar.expert/explorer/${network}/tx/${encodeURIComponent(hash)}`;
}

const STEPS: { key: TxStep; label: string }[] = [
  { key: "building", label: t.ui.txSteps.building },
  { key: "signing", label: t.ui.txSteps.signing },
  { key: "submitting", label: t.ui.txSteps.submitting },
  { key: "confirmed", label: t.ui.txSteps.confirmed },
];

function getStepIndex(step: TxStep): number {
  return STEPS.findIndex((s) => s.key === step);
}

export default function TxProgress({ step, hash }: TxProgressProps) {
  if (step === "failed") {
    return (
      <div className="flex items-center gap-3 px-4 py-3 rounded-xl bg-red-500/10 border border-red-500/20">
        <div className="w-6 h-6 rounded-full bg-accent-red/20 flex items-center justify-center shrink-0">
          <FiX className="w-3.5 h-3.5 text-accent-red" />
        </div>
        <span className="text-sm font-medium text-accent-red">{t.ui.txFailed}</span>
      </div>
    );
  }

  const currentIdx = getStepIndex(step);

  return (
    <div className="space-y-2 px-4 py-3 rounded-xl bg-surface/60 border border-surface-border">
      <div className="flex items-center gap-3">
        {STEPS.map((s, i) => {
        const isComplete = i < currentIdx;
        const isCurrent = i === currentIdx;

        return (
          <React.Fragment key={s.key}>
            <div className="flex items-center gap-2">
              {/* Step indicator */}
              {isComplete ? (
                <div className="w-5 h-5 rounded-full bg-accent-green/20 flex items-center justify-center">
                  <FiCheck className="w-3 h-3 text-accent-green" />
                </div>
              ) : isCurrent ? (
                <Spinner size="sm" />
              ) : (
                <div className="w-5 h-5 rounded-full bg-surface-hover" />
              )}
              <span
                className={`text-xs font-medium ${
                  isComplete
                    ? "text-accent-green"
                    : isCurrent
                      ? "text-primary-400"
                      : "text-slate-600"
                }`}
              >
                {s.label}
              </span>
            </div>
            {/* Connector */}
            {i < STEPS.length - 1 && (
              <div
                className={`flex-1 h-px ${
                  i < currentIdx ? "bg-accent-green/40" : "bg-surface-border"
                }`}
              />
            )}
          </React.Fragment>
        );
        })}
      </div>
      {step === "confirmed" && hash && (
        <a
          href={explorerUrl(hash)}
          target="_blank"
          rel="noreferrer"
          className="block text-xs text-primary-400 hover:text-primary-300 underline"
        >
          View transaction in Stellar Expert
        </a>
      )}
    </div>
  );
}
