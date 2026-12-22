"use client";

import React, { useState, useCallback, useRef } from "react";
import { useWallet } from "@/hooks/useWallet";
import { useToast } from "@/hooks/useToast";
import { createMarket } from "@/services/market";
import { MARKET_CATEGORIES } from "@/types";
import type { MarketCategory } from "@/types";
import { FiPlusCircle, FiImage, FiClock, FiHelpCircle, FiTag } from "react-icons/fi";
import Spinner from "@/components/ui/Spinner";
import TxProgress from "@/components/ui/TxProgress";
import type { TxStage } from "@/hooks/useClaim";
import { t } from "@/i18n";
import { getAllowedImageHosts, isAllowedImageUrl } from "@/utils/imageUrl";

const ALLOWED_IMAGE_HOSTS = getAllowedImageHosts().join(", ");

const DURATION_PRESETS = [
  { label: t.admin.durations.hour1, seconds: 3600 },
  { label: t.admin.durations.hour6, seconds: 21600 },
  { label: t.admin.durations.day1, seconds: 86400 },
  { label: t.admin.durations.day3, seconds: 259200 },
  { label: t.admin.durations.day7, seconds: 604800 },
  { label: t.admin.durations.day30, seconds: 2592000 },
];

// Whole hours inside the contract's MIN_MARKET_DURATION (1h) and MAX_MARKET_DURATION (365d).
const MIN_CUSTOM_HOURS = 1;
const MAX_CUSTOM_HOURS = 365 * 24;

export default function CreateMarketForm() {
  const { publicKey, signTransaction } = useWallet();
  const { showToast } = useToast();
  const [question, setQuestion] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [category, setCategory] = useState<MarketCategory>("Crypto");
  const [durationSecs, setDurationSecs] = useState(86400);
  const [customDuration, setCustomDuration] = useState("");
  const [useCustom, setUseCustom] = useState(false);
  const [stage, setStage] = useState<TxStage>("idle");
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const submittingRef = useRef(false);

  // Number, unlike parseInt, rejects partial input such as "1.5" or "12abc".
  const customHours = Number(customDuration);
  const isCustomValid =
    Number.isInteger(customHours) &&
    customHours >= MIN_CUSTOM_HOURS &&
    customHours <= MAX_CUSTOM_HOURS;
  // null marks an invalid custom duration.
  const effectiveDuration = !useCustom
    ? durationSecs
    : isCustomValid
      ? customHours * 3600
      : null;
  const normalizedImageUrl = imageUrl.trim();
  const imageUrlValid =
    normalizedImageUrl === "" || isAllowedImageUrl(normalizedImageUrl);

  const handleSubmit = useCallback(async () => {
    if (submittingRef.current) return;
    if (!publicKey || !question.trim()) return;
    if (!imageUrlValid) {
      setError(t.admin.invalidImageUrl(ALLOWED_IMAGE_HOSTS));
      return;
    }
    if (effectiveDuration === null) {
      setError(`Duration must be a whole number of hours from ${MIN_CUSTOM_HOURS} to ${MAX_CUSTOM_HOURS}`);
      return;
    }

    submittingRef.current = true;
    setError(null);
    setSuccess(false);
    setStage("building");

    try {
      setStage("signing");
      const result = await createMarket(
        publicKey,
        question.trim(),
        normalizedImageUrl,
        category,
        effectiveDuration,
        signTransaction
      );

      if (result.success) {
        setStage("confirmed");
        setSuccess(true);
        setQuestion("");
        setImageUrl("");
        showToast(t.admin.marketCreated, "success");
        setTimeout(() => setStage("idle"), 3000);
      } else {
        setStage("failed");
        const msg = result.error || t.admin.createFailed;
        setError(msg);
        showToast(msg, "error");
      }
    } catch (err) {
      setStage("failed");
      setError(err instanceof Error ? err.message : t.common.unknownError);
    } finally {
      submittingRef.current = false;
    }
  }, [
    publicKey,
    question,
    normalizedImageUrl,
    imageUrlValid,
    category,
    effectiveDuration,
    signTransaction,
    showToast,
  ]);

  const isSubmitting = stage !== "idle" && stage !== "confirmed" && stage !== "failed";

  return (
    <div className="card">
      <h3 className="font-heading font-semibold text-lg mb-5 flex items-center gap-2">
        <FiPlusCircle className="w-5 h-5 text-primary-400" />
        {t.admin.createMarket}
      </h3>

      <div className="space-y-5">
        {/* Question */}
        <div>
          <label className="flex items-center gap-2 text-sm text-slate-400 mb-1.5">
            <FiHelpCircle className="w-3.5 h-3.5" />
            {t.admin.question}
          </label>
          <textarea
            placeholder={t.admin.questionPlaceholder}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            rows={3}
            maxLength={200}
            className="w-full px-4 py-3 rounded-xl bg-surface-hover border border-surface-border text-white text-sm resize-none focus:outline-none focus:ring-2 focus:ring-primary-500/50"
          />
          <span className="text-xs text-slate-600 mt-1 block text-right">
            {question.length}/200
          </span>
        </div>

        {/* Category */}
        <div>
          <label className="flex items-center gap-2 text-sm text-slate-400 mb-1.5">
            <FiTag className="w-3.5 h-3.5" />
            {t.admin.category}
          </label>
          <div className="flex flex-wrap gap-2">
            {MARKET_CATEGORIES.map((cat) => (
              <button
                key={cat}
                onClick={() => setCategory(cat)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                  category === cat
                    ? "bg-primary-600 text-white"
                    : "bg-surface-hover text-slate-400 hover:text-white border border-surface-border"
                }`}
              >
                {t.categories[cat]}
              </button>
            ))}
          </div>
        </div>

        {/* Image URL */}
        <div>
          <label className="flex items-center gap-2 text-sm text-slate-400 mb-1.5">
            <FiImage className="w-3.5 h-3.5" />
            {t.admin.imageUrl} <span className="text-slate-600">{t.common.optional}</span>
          </label>
          <input
            type="url"
            placeholder="https://images.unsplash.com/market-image.png"
            value={imageUrl}
            onChange={(e) => setImageUrl(e.target.value)}
            aria-invalid={!imageUrlValid}
            aria-describedby="market-image-url-help"
            className="w-full px-4 py-2.5 rounded-xl bg-surface-hover border border-surface-border text-white text-sm focus:outline-none focus:ring-2 focus:ring-primary-500/50"
          />
          <p id="market-image-url-help" className="text-xs text-slate-500 mt-1.5">
            {t.admin.imageUrlHint(ALLOWED_IMAGE_HOSTS)}
          </p>
          {!imageUrlValid && (
            <p role="alert" className="text-xs text-accent-red mt-1.5">
              {t.admin.invalidImageUrl(ALLOWED_IMAGE_HOSTS)}
            </p>
          )}
        </div>

        {/* Duration */}
        <div>
          <label className="flex items-center gap-2 text-sm text-slate-400 mb-2">
            <FiClock className="w-3.5 h-3.5" />
            {t.admin.duration}
          </label>

          <div className="flex flex-wrap gap-2 mb-3">
            {DURATION_PRESETS.map((preset) => (
              <button
                key={preset.seconds}
                onClick={() => {
                  setUseCustom(false);
                  setDurationSecs(preset.seconds);
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                  !useCustom && durationSecs === preset.seconds
                    ? "bg-primary-600 text-white"
                    : "bg-surface-hover text-slate-400 hover:text-white"
                }`}
              >
                {preset.label}
              </button>
            ))}
            <button
              onClick={() => setUseCustom(true)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                useCustom
                  ? "bg-primary-600 text-white"
                  : "bg-surface-hover text-slate-400 hover:text-white"
              }`}
            >
              {t.admin.custom}
            </button>
          </div>

          {useCustom && (
            <div className="flex items-center gap-2">
              <input
                type="number"
                placeholder="24"
                value={customDuration}
                onChange={(e) => setCustomDuration(e.target.value)}
                min={MIN_CUSTOM_HOURS}
                max={MAX_CUSTOM_HOURS}
                step={1}
                aria-label="Custom duration in hours"
                aria-invalid={customDuration !== "" && !isCustomValid}
                className="w-24 px-3 py-2 rounded-xl bg-surface-hover border border-surface-border text-white text-sm focus:outline-none focus:ring-2 focus:ring-primary-500/50"
              />
              <span className="text-sm text-slate-500">{t.admin.hours}</span>
            </div>
          )}
        </div>

        {stage !== "idle" && <TxProgress step={stage} />}
        {error && <p className="text-sm text-accent-red">{error}</p>}
        {success && stage === "confirmed" && (
          <p className="text-sm text-accent-green">{t.admin.marketCreated}</p>
        )}

        <button
          onClick={handleSubmit}
          disabled={isSubmitting || !question.trim() || !publicKey || !imageUrlValid}
          className="btn-primary w-full flex items-center justify-center gap-2 disabled:opacity-50"
        >
          {isSubmitting ? <Spinner size="sm" /> : <FiPlusCircle className="w-4 h-4" />}
          {isSubmitting ? t.admin.creating : t.admin.createMarket}
        </button>
      </div>
    </div>
  );
}
