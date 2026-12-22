"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { FiX } from "react-icons/fi";
import { useWallet } from "@/hooks/useWallet";
import type { WalletType } from "@/wallet/types";
import { t } from "@/i18n";

interface WalletOption {
  id: WalletType;
  name: string;
  description: string;
  icon: string;
}

const WALLETS: WalletOption[] = [
  {
    id: "freighter",
    name: "Freighter",
    description: t.wallet.descriptions.freighter,
    icon: "F",
  },
  {
    id: "xbull",
    name: "xBull",
    description: t.wallet.descriptions.xbull,
    icon: "X",
  },
  {
    id: "albedo",
    name: "Albedo",
    description: t.wallet.descriptions.albedo,
    icon: "A",
  },
];

const ICON_COLORS: Record<WalletType, string> = {
  freighter: "from-blue-500 to-blue-700",
  xbull: "from-orange-500 to-red-600",
  albedo: "from-cyan-400 to-teal-600",
};

const INSTALL_URLS: Partial<Record<WalletType, string>> = {
  freighter: "https://www.freighter.app/",
  xbull: "https://xbull.app/",
};

interface WalletModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export default function WalletModal({ isOpen, onClose }: WalletModalProps) {
  const { connect, connecting } = useWallet();
  const [connectingId, setConnectingId] = useState<WalletType | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missingWallet, setMissingWallet] = useState<WalletOption | null>(null);
  const [mounted, setMounted] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  // Lock body scroll when open
  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = "hidden";
    } else {
      document.body.style.overflow = "";
    }
    return () => {
      document.body.style.overflow = "";
    };
  }, [isOpen]);

  // Close on Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isOpen) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    previouslyFocused.current = document.activeElement as HTMLElement;
    const dialog = dialogRef.current;
    const focusable = () => dialog?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input, [tabindex]:not([tabindex="-1"])',
    ) ?? [];
    focusable()[0]?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = focusable();
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    };
    document.addEventListener("keydown", trap);
    return () => {
      document.removeEventListener("keydown", trap);
      previouslyFocused.current?.focus();
    };
  }, [isOpen]);

  const handleConnect = useCallback(
    async (wallet: WalletOption) => {
      setConnectingId(wallet.id);
      setError(null);
      setMissingWallet(null);
      try {
        await connect(wallet.id);
        onClose();
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : typeof err === "object" && err !== null && "message" in err && typeof err.message === "string"
              ? err.message
              : t.wallet.connectFailed;
        setError(message);
        if (message.toLowerCase().includes("not installed")) setMissingWallet(wallet);
      } finally {
        setConnectingId(null);
      }
    },
    [connect, onClose]
  );

  // Reset error when modal closes
  useEffect(() => {
    if (!isOpen) {
      setError(null);
      setConnectingId(null);
      setMissingWallet(null);
    }
  }, [isOpen]);

  if (!mounted) return null;

  const modal = (
    <div
      className={`fixed inset-0 z-[100] flex items-center justify-center transition-opacity duration-300 ${
        isOpen ? "opacity-100" : "opacity-0 pointer-events-none"
      }`}
    >
      {/* Backdrop */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="wallet-modal-title"
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Modal content */}
      <div
        className={`relative w-full max-w-md mx-4 bg-surface-card border border-surface-border rounded-2xl shadow-2xl shadow-black/50 transform transition-all duration-300 ${
          isOpen ? "scale-100 opacity-100" : "scale-95 opacity-0"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-6 pb-2">
          <h3 id="wallet-modal-title" className="font-heading font-semibold text-lg text-slate-100">
            {t.wallet.connect}
          </h3>
          <button
            onClick={onClose}
            className="p-2 rounded-lg text-slate-500 hover:text-white hover:bg-surface-hover transition-colors"
            aria-label={t.common.close}
          >
            <FiX className="w-5 h-5" />
          </button>
        </div>

        <p className="px-6 text-sm text-slate-500 mb-4">
          {t.wallet.choose}
        </p>

        {/* Error banner */}
        {error && (
          <div className="mx-6 mb-3 px-4 py-2.5 rounded-xl bg-red-500/10 border border-red-500/20 text-sm text-red-400">
            {error}
            {missingWallet && INSTALL_URLS[missingWallet.id] && (
              <a
                className="mt-1 block font-medium underline hover:text-red-300"
                href={INSTALL_URLS[missingWallet.id]}
                target="_blank"
                rel="noreferrer"
              >
                {t.wallet.install(missingWallet.name)}
              </a>
            )}
          </div>
        )}

        {/* Wallet list */}
        <div className="px-6 pb-6 space-y-2">
          {WALLETS.map((wallet) => {
            const isLoading = connectingId === wallet.id;
            return (
              <button
                key={wallet.id}
                onClick={() => handleConnect(wallet)}
                disabled={connecting}
                className="w-full flex items-center gap-4 p-4 rounded-xl border border-surface-border hover:border-primary-600/50 hover:bg-surface-hover transition-all duration-200 group disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {/* Wallet icon */}
                <div
                  className={`w-10 h-10 rounded-xl bg-gradient-to-br ${ICON_COLORS[wallet.id]} flex items-center justify-center text-white font-heading font-bold text-lg shrink-0`}
                >
                  {wallet.icon}
                </div>

                {/* Info */}
                <div className="flex-1 text-left">
                  <p className="text-sm font-semibold text-slate-200 group-hover:text-white transition-colors">
                    {wallet.name}
                  </p>
                  <p className="text-xs text-slate-500">
                    {wallet.description}
                  </p>
                </div>

                {/* Loading spinner */}
                {isLoading && (
                  <div className="w-5 h-5 border-2 border-primary-500 border-t-transparent rounded-full animate-spin" />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
