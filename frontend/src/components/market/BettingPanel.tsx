"use client";

import React, { useState, useMemo, useEffect } from "react";
import { FiAlertCircle } from "react-icons/fi";
import type { Market, Bet } from "@/types";
import { useWallet } from "@/hooks/useWallet";
import { useBet, type TxStage } from "@/hooks/useBet";
import { useToast } from "@/hooks/useToast";
import { calculatePayout, calculateOdds, parseStrictAmount } from "@/utils/helpers";
import {
  WIN_POINTS,
  LOSE_POINTS,
  WIN_TOKENS,
  LOSE_TOKENS,
  TOTAL_FEE_BPS,
  MIN_BET_XLM,
  MAX_BETS_PER_USER,
} from "@/config/network";
import TxProgress from "@/components/ui/TxProgress";
import ShareBetButton from "@/components/social/ShareBetButton";
import { t } from "@/i18n";

const QUICK_AMOUNTS = [1, 5, 10, 50, 100];

// Stellar accounts must keep a minimum balance locked (base reserve + per-entry
// reserve) that can never be spent, plus a little headroom for the network fee
// on the bet transaction itself. Betting the *entire* wallet balance traps the
// XLM transfer with "resulting balance is not within the allowed range"
// (Error(Contract, #10)). We reserve a safe buffer so the spendable amount is
// always transferable. ~1 XLM base reserve + entry reserves + fee headroom.
const RESERVE_BUFFER_XLM = 1.2;

interface BettingPanelProps {
  market: Market;
  userBet: Bet | null;
  balance: number;
  /**
   * True while the wallet balance is being fetched or refreshed. Betting is held
   * until it clears so a bet is never validated against a zero or stale balance.
   */
  balanceLoading?: boolean;
  /** Bets the user has already placed on this market (capped on-chain). */
  userBetCount?: number;
  onSuccess?: () => void;
}

function stageTxStep(stage: TxStage): "building" | "signing" | "submitting" | "confirmed" | "failed" {
  if (stage === "idle") return "building";
  return stage;
}

export default function BettingPanel({
  market,
  userBet,
  balance,
  balanceLoading = false,
  userBetCount = 0,
  onSuccess,
}: BettingPanelProps) {
  const { publicKey, connected } = useWallet();
  const { submit, result, loading, stage, error, reset } = useBet();
  const { showToast } = useToast();

  const [side, setSide] = useState<boolean>(userBet?.isYes ?? true);
  const [amountStr, setAmountStr] = useState("");
  const [showShare, setShowShare] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = React.useRef(false);
  // Set when the user has reviewed the bet summary and is deciding whether to sign.
  const [confirming, setConfirming] = useState(false);
  // React state updates are not synchronous. These refs lock the flow on the
  // first click so rapid double clicks cannot open two confirmations or send
  // two signing requests before the component re-renders (#1005).
  const confirmingRef = React.useRef(false);

  // Any change to the bet invalidates the summary the user reviewed.
  useEffect(() => {
    confirmingRef.current = false;
    setConfirming(false);
  }, [side, amountStr]);

  // Lock side if user already has a bet
  useEffect(() => {
    if (userBet) setSide(userBet.isYes);
  }, [userBet]);

  const parsedAmount = parseStrictAmount(amountStr);
  const amount = isNaN(parsedAmount) ? 0 : parsedAmount;
  const feeAmount = (amount * TOTAL_FEE_BPS) / 10000;
  const netAmount = amount - feeAmount;

  const isActive =
    !market.resolved &&
    !market.cancelled &&
    market.endTime > Math.floor(Date.now() / 1000);

  // Spendable = total balance minus the locked Stellar reserve + fee headroom.
  // Never let it go negative.
  const spendable = Math.max(0, balance - RESERVE_BUFFER_XLM);

  // The contract has no maximum bet amount. Its per-user limits are a minimum bet
  // and a cap on the number of bets per market, so the largest bet MAX may offer
  // is the whole-XLM spendable balance, and only while the user can still bet.
  const maxBetAmount = Math.max(0, Math.floor(spendable));
  const canAffordMinBet = maxBetAmount >= MIN_BET_XLM;
  const betLimitReached = userBetCount >= MAX_BETS_PER_USER;

  const isBusy = loading || isSubmitting;
  const isMinValid = amount >= MIN_BET_XLM;
  const isBalanceValid = amount <= spendable;
  const canSubmit =
    connected &&
    isActive &&
    !balanceLoading &&
    !betLimitReached &&
    isMinValid &&
    isBalanceValid &&
    !isBusy;

  // Calculate potential payout and live projected odds
  const { yesPercent, noPercent } = calculateOdds(
    market.totalYes,
    market.totalNo
  );

  const projectedOdds = useMemo(() => {
    if (netAmount <= 0) return { yesPercent, noPercent };
    const simulatedYes = side ? market.totalYes + netAmount : market.totalYes;
    const simulatedNo = !side ? market.totalNo + netAmount : market.totalNo;
    return calculateOdds(simulatedYes, simulatedNo);
  }, [yesPercent, noPercent, netAmount, side, market.totalYes, market.totalNo]);

  const oddsShift = useMemo(() => {
    if (netAmount <= 0) return 0;
    return side
      ? projectedOdds.yesPercent - yesPercent
      : projectedOdds.noPercent - noPercent;
  }, [netAmount, side, projectedOdds, yesPercent, noPercent]);

  const payout = useMemo(() => {
    const winningSide = side ? market.totalYes + netAmount : market.totalNo + netAmount;
    const totalPool = market.totalYes + market.totalNo + netAmount;
    const existingBet = userBet && userBet.isYes === side ? userBet.amount : 0;
    const userTotal = existingBet + netAmount;
    return calculatePayout(userTotal, winningSide, totalPool);
  }, [side, netAmount, market.totalYes, market.totalNo, userBet]);

  const profit = payout - (userBet?.isYes === side ? userBet.amount : 0) - netAmount;
  const profitPercent =
    netAmount > 0 ? formatNumber((profit / netAmount) * 100, 0, 0) : "0";

  // Step 1: show the summary. Nothing is sent to the wallet yet.
  const requestConfirm = () => {
    if (!canSubmit || isBusy || confirmingRef.current || isSubmittingRef.current) return;
    confirmingRef.current = true;
    setConfirming(true);
  };

  const cancelConfirm = () => {
    confirmingRef.current = false;
    setConfirming(false);
  };

  // Step 2: the user confirmed the summary; this is the call that opens the wallet.
  const handleSubmit = async () => {
    if (!canSubmit || isSubmittingRef.current || loading) return;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      reset();
      // Pass the raw decimal text through, not the parsed `amount` float — it
      // keeps the on-chain stroop conversion exact (#808) instead of round-
      // tripping through a float that may have already lost precision.
      await submit(market.id, side, amountStr.trim());
    } finally {
      isSubmittingRef.current = false;
      confirmingRef.current = false;
      setIsSubmitting(false);
      setConfirming(false);
    }
  };

  // Show share button after confirmed
  const prevStageRef = React.useRef<TxStage>("idle");
  useEffect(() => {
    if (stage === "confirmed" && prevStageRef.current !== "confirmed") {
      setShowShare(true);
      showToast(t.betting.placedToast(formatNumber(amount, 0, 7), side ? t.common.yes : t.common.no), "success");
      onSuccess?.();
    } else if (stage === "failed" && prevStageRef.current !== "failed" && error) {
      showToast(error, "error");
    }
    prevStageRef.current = stage;
  }, [stage, error]);

  const handleSetMax = () => {
    // Max = spendable balance (keeps the locked reserve + fee headroom intact),
    // floored to whole XLM. Offer nothing the contract would reject: not while the
    // balance is loading, not once the per-market bet limit is hit, and not when
    // the spendable balance cannot cover the minimum bet.
    if (balanceLoading || betLimitReached || !canAffordMinBet) return;
    setAmountStr(maxBetAmount.toString());
  };

  const hasExistingBet = userBet !== null;
  const oppositeDisabled = hasExistingBet;
  const heldSide = userBet?.isYes ? t.common.yes : t.common.no;
  const lockedSide = userBet?.isYes ? t.common.no : t.common.yes;

  return (
    <div className="card space-y-5">
      <h3 className="font-heading font-semibold text-lg text-slate-100">
        {t.betting.title}
      </h3>

      {/* Existing position */}
      {hasExistingBet && (
        <div className="px-4 py-3 rounded-xl bg-primary-600/10 border border-primary-600/20 text-sm">
          <span className="text-primary-400 font-medium">
            {t.betting.position(formatNumber(userBet.amount, 2), heldSide)}
          </span>
        </div>
      )}

      {/* YES / NO choices */}
      <div className="grid grid-cols-2 gap-3" role="radiogroup" aria-label={t.betting.sideGroup}>
        <button
          role="radio"
          aria-checked={side === true}
          onClick={() => (!oppositeDisabled || side === true) && !isBusy ? setSide(true) : undefined}
          disabled={(oppositeDisabled && !side) || isBusy}
          className={`relative py-3 rounded-xl font-semibold text-sm transition-all duration-200 ${
            side === true
              ? "bg-accent-green/20 text-accent-green border-2 border-accent-green shadow-lg shadow-accent-green/10"
              : oppositeDisabled || isBusy
                ? "bg-surface-hover text-slate-600 border border-surface-border cursor-not-allowed"
                : "bg-surface-card text-slate-400 border border-surface-border hover:border-accent-green/50 hover:text-accent-green"
          }`}
          title={oppositeDisabled && !side ? t.betting.alreadyBet(heldSide) : undefined}
          aria-describedby={oppositeDisabled && !side ? "opposite-side-note" : undefined}
        >
          {t.common.yes} ({side === true && netAmount > 0 ? projectedOdds.yesPercent : yesPercent}%)
        </button>
        <button
          role="radio"
          aria-checked={side === false}
          onClick={() => (!oppositeDisabled || side === false) && !isBusy ? setSide(false) : undefined}
          disabled={(oppositeDisabled && side) || isBusy}
          className={`relative py-3 rounded-xl font-semibold text-sm transition-all duration-200 ${
            side === false
              ? "bg-accent-red/20 text-accent-red border-2 border-accent-red shadow-lg shadow-accent-red/10"
              : oppositeDisabled || isBusy
                ? "bg-surface-hover text-slate-600 border border-surface-border cursor-not-allowed"
                : "bg-surface-card text-slate-400 border border-surface-border hover:border-accent-red/50 hover:text-accent-red"
          }`}
          title={oppositeDisabled && side ? t.betting.alreadyBet(heldSide) : undefined}
          aria-describedby={oppositeDisabled && side ? "opposite-side-note" : undefined}
        >
          {t.common.no} ({side === false && netAmount > 0 ? projectedOdds.noPercent : noPercent}%)
        </button>
      </div>

      {/* Why the other side is unavailable: the contract allows one side per market */}
      {hasExistingBet && (
        <p
          id="opposite-side-note"
          role="note"
          className="text-xs leading-snug text-amber-400"
        >
          {t.betting.oneSideNote(heldSide, lockedSide)}
        </p>
      )}

      {/* Amount input */}
      <div className="space-y-2">
        <label className="text-xs text-slate-500 font-medium">{t.betting.amountLabel}</label>
        <div className="relative">
          <input
            type="number"
            value={amountStr}
            onChange={(e) => setAmountStr(e.target.value)}
            placeholder="0.00"
            min="1"
            step="any"
            disabled={!isActive || isBusy}
            className="w-full px-4 py-3 rounded-xl bg-surface border border-surface-border text-slate-100 text-lg font-medium placeholder-slate-600 focus:outline-none focus:border-primary-600/50 focus:ring-1 focus:ring-primary-600/25 transition-all disabled:opacity-50"
          />
        </div>

        {/* Quick amount buttons */}
        <div className="flex items-center gap-2">
          {QUICK_AMOUNTS.map((qa) => (
            <button
              key={qa}
              onClick={() => setAmountStr(qa.toString())}
              disabled={!isActive || isBusy}
              className="flex-1 py-1.5 rounded-lg text-xs font-medium bg-surface-card border border-surface-border text-slate-400 hover:text-white hover:border-primary-600/50 transition-colors disabled:opacity-50"
            >
              {qa}
            </button>
          ))}
          <button
            onClick={handleSetMax}
            disabled={
              !isActive ||
              isBusy ||
              balanceLoading ||
              betLimitReached ||
              !canAffordMinBet
            }
            className="flex-1 py-1.5 rounded-lg text-xs font-medium bg-primary-600/15 border border-primary-600/30 text-primary-400 hover:bg-primary-600/25 transition-colors disabled:opacity-50"
          >
            {t.betting.max}
          </button>
        </div>

        {/* Wallet balance */}
        {balanceLoading ? (
          <p className="text-xs text-slate-600" role="status">
            {t.betting.balanceLoading}
          </p>
        ) : (
          <p className="text-xs text-slate-600">
            {t.betting.balance(formatNumber(balance, 2))}
            <span className="text-slate-700">
              {" "}{t.betting.bettable(formatNumber(spendable, 2))}
            </span>
          </p>
        )}
        {connected && isActive && !balanceLoading && !canAffordMinBet && (
          <p className="text-xs text-slate-500">
            {t.betting.belowMinimumBalance(MIN_BET_XLM)}
          </p>
        )}
        {userBetCount > 0 && !betLimitReached && (
          <p className="text-xs text-slate-600">
            {t.betting.betsPlaced(userBetCount, MAX_BETS_PER_USER)}
          </p>
        )}
      </div>

      {/* Payout calculator */}
      {amount > 0 && (
        <div className="space-y-2 px-4 py-3 rounded-xl bg-surface/60 border border-surface-border">
          {/* Live Odds Preview */}
          <div className="flex items-center justify-between text-sm">
            <span className="text-slate-400 font-medium">{t.betting.liveOdds}</span>
            <span className="text-slate-200 font-medium">
              {side ? (
                <>
                  {t.common.yes} {yesPercent}%{" "}
                  <span className="text-accent-green">
                    → {projectedOdds.yesPercent}%
                  </span>
                  {oddsShift !== 0 && (
                    <span className="text-xs text-slate-400 ml-1">
                      ({oddsShift > 0 ? `+${oddsShift}` : oddsShift}%)
                    </span>
                  )}
                </>
              ) : (
                <>
                  {t.common.no} {noPercent}%{" "}
                  <span className="text-accent-green">
                    → {projectedOdds.noPercent}%
                  </span>
                  {oddsShift !== 0 && (
                    <span className="text-xs text-slate-400 ml-1">
                      ({oddsShift > 0 ? `+${oddsShift}` : oddsShift}%)
                    </span>
                  )}
                </>
              )}
            </span>
          </div>

          <div className="flex items-center justify-between text-sm">
            <span className="text-slate-500">
              {t.betting.platformFee(bpsToPercent(TOTAL_FEE_BPS))}
            </span>
            <span className="text-slate-400">{formatNumber(feeAmount, 2)} XLM</span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-slate-500">{t.betting.netBet}</span>
            <span className="text-slate-300 font-medium">{formatNumber(netAmount, 2)} XLM</span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-slate-500">{t.betting.ifYouWin}</span>
            <span className="text-accent-green font-medium">
              {formatNumber(payout, 2)} XLM (+{profitPercent}%)
            </span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-slate-500">{t.betting.payoutRate}</span>
            <span className="text-slate-300 font-medium">
              {netAmount > 0 ? `${formatNumber(payout / netAmount, 2)}x` : "-"}
            </span>
          </div>
          <div className="border-t border-surface-border my-1" />
          <div className="flex items-center justify-between text-xs text-slate-600">
            <span>{t.betting.networkFee}</span>
            <span>{hasExistingBet ? t.betting.networkFeeRepeat : t.betting.networkFeeFirst}</span>
          </div>
          {!hasExistingBet && (
            <p className="text-[11px] leading-snug text-slate-600">
              {t.betting.storageFeeNote}
            </p>
          )}
          <div className="text-xs text-slate-500">
            {t.betting.rewards(WIN_POINTS, WIN_TOKENS, LOSE_POINTS, LOSE_TOKENS)}
          </div>
        </div>
      )}

      {/* Validation messages */}
      {betLimitReached && (
        <div role="alert" className="flex items-start gap-2 text-xs text-accent-red">
          <FiAlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>
            {t.betting.limitReachedMessage(MAX_BETS_PER_USER)}
          </span>
        </div>
      )}
      {amountStr && !isMinValid && (
        <div className="flex items-center gap-2 text-xs text-accent-red">
          <FiAlertCircle className="w-3.5 h-3.5 shrink-0" />
          {t.betting.minimumBet(MIN_BET_XLM)}
        </div>
      )}
      {amountStr && isMinValid && !isBalanceValid && (
        <div className="flex items-start gap-2 text-xs text-accent-red">
          <FiAlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>
            {t.betting.insufficientBefore}{" "}
            <span className="font-medium">{formatNumber(spendable, 2)} XLM</span>{" "}
            {t.betting.insufficientAfter(formatNumber(RESERVE_BUFFER_XLM))}
          </span>
        </div>
      )}

      {/* Tx progress */}
      {stage !== "idle" && stage !== "confirmed" && (
        <TxProgress step={stageTxStep(stage)} hash={result?.hash} />
      )}

      {/* Error message */}
      {error && (
        <div className="px-4 py-2.5 rounded-xl bg-red-500/10 border border-red-500/20 text-sm text-red-400">
          {error}
        </div>
      )}

      {/* Submit button */}
      {confirming && !showShare && (
        <div
          role="dialog"
          aria-modal="false"
          aria-labelledby="bet-confirm-title"
          className="space-y-3 px-4 py-4 rounded-xl bg-surface/80 border border-primary-600/40"
        >
          <p id="bet-confirm-title" className="text-sm font-semibold text-slate-100">
            {t.betting.confirmTitle}
          </p>
          <dl className="space-y-1.5 text-sm">
            <div className="flex items-center justify-between">
              <dt className="text-slate-500">{t.betting.side}</dt>
              <dd className={`font-medium ${side ? "text-accent-green" : "text-accent-red"}`}>
                {side ? t.common.yes : t.common.no}
              </dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-slate-500">{t.betting.amount}</dt>
              <dd className="text-slate-200 font-medium">{formatNumber(amount, 2)} XLM</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-slate-500">{t.betting.platformFee(bpsToPercent(TOTAL_FEE_BPS))}</dt>
              <dd className="text-slate-400">{formatNumber(feeAmount, 2)} XLM</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-slate-500">{t.betting.stakedAfterFee}</dt>
              <dd className="text-slate-300">{formatNumber(netAmount, 2)} XLM</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-slate-500">{t.betting.expectedPayout}</dt>
              <dd className="text-accent-green font-medium">{formatNumber(payout, 2)} XLM</dd>
            </div>
          </dl>
          {!hasExistingBet && (
            <p className="text-[11px] leading-snug text-amber-400">
              {t.betting.oneSideWarning(
                side ? t.common.yes : t.common.no,
                side ? t.common.no : t.common.yes
              )}
            </p>
          )}
          <p className="text-[11px] leading-snug text-slate-600">
            {hasExistingBet ? t.betting.signNoticeRepeat : t.betting.signNoticeFirst}
          </p>
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={cancelConfirm}
              disabled={isBusy}
              aria-busy={isBusy}
              className="w-full btn-secondary py-2.5 text-sm disabled:opacity-50"
            >
              {t.common.cancel}
            </button>
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={!canSubmit || isSubmitting}
              aria-busy={isSubmitting}
              className="w-full btn-primary py-2.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSubmitting ? t.betting.signing : t.betting.confirmAndSign}
            </button>
          </div>
        </div>
      )}

      {!showShare && !confirming ? (
        <button
          onClick={requestConfirm}
          disabled={!canSubmit}
          aria-busy={isBusy}
          className="w-full btn-primary py-3 text-base disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {!connected
            ? t.wallet.connect
            : !isActive
              ? t.betting.marketClosed
              : balanceLoading
                ? t.betting.loadingBalance
                : betLimitReached
                  ? t.betting.limitReached
                  : isBusy
                    ? t.betting.processing
                    : hasExistingBet
                      ? t.betting.increasePosition
                      : t.betting.placeBet}
        </button>
      ) : showShare ? (
        <div className="space-y-3">
          <div className="text-center text-sm text-accent-green font-medium">
            {t.betting.success}
          </div>
          <TxProgress step="confirmed" hash={result?.hash} />
          <ShareBetButton
            question={market.question}
            amount={amount}
            side={side ? "YES" : "NO"}
            marketId={market.id}
            referralAddress={publicKey || undefined}
          />
          <button
            onClick={() => {
              confirmingRef.current = false;
              setShowShare(false);
              setAmountStr("");
              reset();
            }}
            className="w-full btn-secondary py-2.5 text-sm"
          >
            {t.betting.another}
          </button>
        </div>
      ) : null}
    </div>
  );
}
