"use client";

import React, { useState, useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  buildShareText,
  buildTwitterShareUrl,
  buildTelegramShareUrl,
  buildWhatsAppShareUrl,
  getMarketUrl,
} from "@/utils/share";
import { stroopsToXlm } from "@/utils/stroops";
import { formatNumber } from "@/utils/helpers";
import { FiX, FiCopy, FiCheck, FiExternalLink } from "react-icons/fi";
import { t } from "@/i18n";

interface SocialShareModalProps {
  question: string;
  amount: number;
  side: "YES" | "NO";
  marketId: number;
  referralAddress?: string;
  onClose: () => void;
}

const PLATFORMS = [
  {
    key: "twitter",
    label: "X (Twitter)",
    emoji: "\ud83d\udc26",
    bg: "bg-[#1DA1F2]/10 border-[#1DA1F2]/20 hover:bg-[#1DA1F2]/20 text-[#1DA1F2]",
    buildUrl: buildTwitterShareUrl,
  },
  {
    key: "telegram",
    label: "Telegram",
    emoji: "\u2708\ufe0f",
    bg: "bg-[#0088cc]/10 border-[#0088cc]/20 hover:bg-[#0088cc]/20 text-[#0088cc]",
    buildUrl: buildTelegramShareUrl,
  },
  {
    key: "whatsapp",
    label: "WhatsApp",
    emoji: "\ud83d\udcac",
    bg: "bg-[#25D366]/10 border-[#25D366]/20 hover:bg-[#25D366]/20 text-[#25D366]",
    buildUrl: buildWhatsAppShareUrl,
  },
] as const;

export default function SocialShareModal({
  question,
  amount,
  side,
  marketId,
  referralAddress,
  onClose,
}: SocialShareModalProps) {
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);

  const shareText = buildShareText(question, amount, side, marketId, referralAddress);
  const marketUrl = getMarketUrl(marketId, referralAddress);

  // Escape key to close
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  // Lock body scroll
  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
    };
  }, []);

  useEffect(() => {
    previouslyFocused.current = document.activeElement as HTMLElement;
    const dialog = dialogRef.current;
    const focusable = () => dialog?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    ) ?? [];
    focusable()[0]?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = focusable();
      if (!items.length) return;
      const first = items[0]; const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", trap);
    return () => { document.removeEventListener("keydown", trap); previouslyFocused.current?.focus(); };
  }, []);

  const handleCopy = useCallback(async () => {
    await navigator.clipboard.writeText(marketUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [marketUrl]);

  const modal = (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-modal-title"
        className="card max-w-md w-full mx-4 relative"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Close button */}
        <button
          onClick={onClose}
          className="absolute top-4 right-4 p-2 rounded-lg text-slate-400 hover:text-white hover:bg-surface-hover transition-colors"
          aria-label={t.common.close}
        >
          <FiX className="w-5 h-5" />
        </button>

        <h3 id="share-modal-title" className="font-heading font-semibold text-lg mb-2">
          {t.share.title}
        </h3>
        <p className="text-sm text-slate-400 mb-5 line-clamp-2">
          {question}
        </p>

        {/* Prediction summary */}
        <div className="flex items-center gap-3 p-3 rounded-xl bg-surface-hover/50 mb-5">
          <span
            className={`px-3 py-1 rounded-lg text-sm font-bold ${
              side === "YES"
                ? "bg-accent-green/20 text-accent-green"
                : "bg-accent-red/20 text-accent-red"
            }`}
          >
            {side === "YES" ? t.common.yes : t.common.no}
          </span>
          <span className="text-sm text-slate-300">
            {formatNumber(stroopsToXlm(amount), 2)} XLM
          </span>
        </div>

        {/* Share buttons */}
        <div className="space-y-2 mb-4">
          {PLATFORMS.map(({ key, label, emoji, bg, buildUrl }) => (
            <a
              key={key}
              href={buildUrl(shareText, marketUrl)}
              target="_blank"
              rel="noopener noreferrer"
              className={`flex items-center gap-3 w-full px-4 py-3 rounded-xl border transition-colors ${bg}`}
            >
              <span className="text-lg">{emoji}</span>
              <span className="text-sm font-medium flex-1">{label}</span>
              <FiExternalLink className="w-4 h-4 opacity-50" />
            </a>
          ))}
        </div>

        {/* Copy Link */}
        <button
          onClick={handleCopy}
          className="flex items-center gap-3 w-full px-4 py-3 rounded-xl border border-surface-border bg-surface-hover/30 hover:bg-surface-hover transition-colors"
        >
          {copied ? (
            <FiCheck className="w-5 h-5 text-accent-green" />
          ) : (
            <FiCopy className="w-5 h-5 text-slate-400" />
          )}
          <span className="text-sm font-medium">
            {copied ? t.share.copied : t.share.copy}
          </span>
        </button>
      </div>
    </div>
  );

  if (typeof window === "undefined") return null;
  return createPortal(modal, document.body);
}
