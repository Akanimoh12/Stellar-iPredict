"use client";

import React from "react";
import type { Market, Bet } from "@/types";
import { useClaim } from "@/hooks/useClaim";
import { useToast } from "@/hooks/useToast";
import { displayXLM, calculatePayout } from "@/utils/helpers";
import Badge from "@/components/ui/Badge";
import TxProgress from "@/components/ui/TxProgress";
import Spinner from "@/components/ui/Spinner";
import EmptyState from "@/components/ui/EmptyState";
import { FiFileText } from "react-icons/fi";
import { t } from "@/i18n";

const PAGE_SIZE = 10;

interface BetHistoryItem {
  market: Market;
  bet: Bet;
}

interface BetHistoryProps {
  bets: BetHistoryItem[];
  loading?: boolean;
}

function getOutcomeStatus(market: Market, bet: Bet) {
  if (market.cancelled) return { label: t.status.cancelled, variant: "cancelled" as const };
  if (!market.resolved) return { label: t.status.pending, variant: "pending" as const };
  const won = market.outcome === bet.isYes;
  return won
    ? { label: t.status.won, variant: "won" as const }
    : { label: t.status.lost, variant: "lost" as const };
}

export default function BetHistory({ bets, loading }: BetHistoryProps) {
  const { submit, loading: claiming, stage, error, reset } = useClaim();
  const { showToast } = useToast();
  const [claimingId, setClaimingId] = React.useState<number | null>(null);
  const [page, setPage] = React.useState(0);
  const isClaimingRef = React.useRef<number | null>(null);
  const totalPages = Math.max(1, Math.ceil(bets.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages - 1);
  const startIndex = currentPage * PAGE_SIZE;
  const visibleBets = bets.slice(startIndex, startIndex + PAGE_SIZE);

  React.useEffect(() => {
    setPage(0);
  }, [bets.length]);

  React.useEffect(() => {
    if (stage === "confirmed") {
      showToast(t.history.claimed, "success");
    } else if (stage === "failed" && error) {
      showToast(error, "error");
    }
  }, [stage, error, showToast]);

  const handleClaim = async (marketId: number) => {
    if (claiming || isClaimingRef.current !== null) return;
    isClaimingRef.current = marketId;
    setClaimingId(marketId);
    try {
      await submit(marketId);
    } finally {
      isClaimingRef.current = null;
    }
  };

  if (loading) {
    return (
      <div className="card">
        <h3 className="font-heading font-semibold mb-4">{t.history.title}</h3>
        <div className="flex justify-center py-8">
          <Spinner size="lg" />
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <h3 className="font-heading font-semibold text-lg mb-4">{t.history.title}</h3>

      {bets.length === 0 ? (
        <EmptyState
          title={t.history.emptyTitle}
          description={t.history.emptyDescription}
          icon={FiFileText}
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-500 border-b border-surface-border">
                <th className="pb-3 pr-4">{t.history.market}</th>
                <th className="pb-3 pr-4">{t.betting.side}</th>
                <th className="pb-3 pr-4 text-right">{t.betting.amount}</th>
                <th className="pb-3 pr-4">{t.history.outcome}</th>
                <th className="pb-3 pr-4 text-right">{t.history.payout}</th>
                <th className="pb-3">{t.history.action}</th>
              </tr>
            </thead>
            <tbody>
              {visibleBets.map(({ market, bet }, index) => {
                const status = getOutcomeStatus(market, bet);
                const won = market.resolved && market.outcome === bet.isYes;
                const payout = won
                  ? calculatePayout(
                      bet.amount,
                      bet.isYes ? market.totalYes : market.totalNo,
                      market.totalYes + market.totalNo
                    )
                  : 0;
                const canClaim =
                  (won || market.cancelled) && !bet.claimed && market.resolved || market.cancelled;
                const isThisClaiming = claimingId === market.id && claiming;

                return (
                  <tr
                    key={`${market.id}-${startIndex + index}`}
                    className="border-b border-surface-border/50 hover:bg-surface-hover/20"
                  >
                    <td className="py-3 pr-4 max-w-[200px]">
                      <span className="line-clamp-1">{market.question}</span>
                    </td>
                    <td className="py-3 pr-4">
                      <span
                        className={`font-medium ${
                          bet.isYes ? "text-accent-green" : "text-accent-red"
                        }`}
                      >
                        {bet.isYes ? t.common.yes : t.common.no}
                      </span>
                    </td>
                    <td className="py-3 pr-4 text-right">
                      {displayXLM(bet.amount)}
                    </td>
                    <td className="py-3 pr-4">
                      <Badge variant={status.variant} showIcon>
                        {status.label}
                      </Badge>
                    </td>
                    <td className="py-3 pr-4 text-right">
                      {payout > 0 ? (
                        <span className="text-accent-green font-medium">
                          +{displayXLM(payout)}
                        </span>
                      ) : (
                        <span className="text-slate-600">—</span>
                      )}
                    </td>
                    <td className="py-3">
                      {isThisClaiming ? (
                        <TxProgress step={stage === "idle" ? "building" : stage} />
                      ) : canClaim && !bet.claimed ? (
                        <button
                          onClick={() => handleClaim(market.id)}
                          disabled={claiming || claimingId !== null}
                          className="btn-primary text-xs px-3 py-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {t.history.claim}
                        </button>
                      ) : bet.claimed ? (
                        <span className="text-xs text-slate-500">{t.status.claimed}</span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {bets.length > 0 && (
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-4">
          <p role="status" aria-live="polite" className="text-xs text-slate-500">
            {t.history.showing(
              startIndex + 1,
              Math.min(startIndex + PAGE_SIZE, bets.length),
              bets.length
            )}
          </p>
          {totalPages > 1 && (
            <div className="flex items-center gap-2">
              <button
                onClick={() => setPage((value) => Math.max(0, value - 1))}
                disabled={currentPage === 0}
                className="px-3 py-1.5 rounded-lg bg-surface-hover border border-surface-border text-slate-300 text-xs font-medium disabled:opacity-40"
              >
                {t.history.previous}
              </button>
              <span className="text-xs text-slate-500 px-2">
                {t.history.page(currentPage + 1, totalPages)}
              </span>
              <button
                onClick={() => setPage((value) => Math.min(totalPages - 1, value + 1))}
                disabled={currentPage >= totalPages - 1}
                className="px-3 py-1.5 rounded-lg bg-surface-hover border border-surface-border text-slate-300 text-xs font-medium disabled:opacity-40"
              >
                {t.history.next}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
