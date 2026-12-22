"use client";

import React, { useState } from "react";
import { useLeaderboard, type LeaderboardTab } from "@/hooks/useLeaderboard";
import { useWallet } from "@/hooks/useWallet";
import LeaderboardTabs from "@/components/leaderboard/LeaderboardTabs";
import LeaderboardTable from "@/components/leaderboard/LeaderboardTable";
import Skeleton from "@/components/ui/Skeleton";
import EmptyState from "@/components/ui/EmptyState";
import ErrorBoundary from "@/components/ui/ErrorBoundary";
import { FiAlertTriangle, FiAward } from "react-icons/fi";
import { t } from "@/i18n";

export default function LeaderboardPage() {
  const [tab, setTab] = useState<LeaderboardTab>("top_predictors");
  const { data: players, loading, error, refetch } = useLeaderboard(tab);
  const { publicKey } = useWallet();

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 sm:py-12">
      {/* Header */}
      <div className="mb-8">
        <div className="flex items-center gap-3 mb-2">
          <h1 className="font-heading text-3xl sm:text-4xl font-bold">
            Leaderboard
          </h1>
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-accent-green/10 border border-accent-green/20 text-xs font-medium text-accent-green">
            <span className="w-1.5 h-1.5 rounded-full bg-accent-green animate-pulse" />
            Live
          </span>
        </div>
        <p className="text-slate-400">
          Rankings update in real-time from onchain data.
        </p>
      </div>

      {/* Tabs */}
      <div className="mb-6">
        <LeaderboardTabs
          activeTab={tab}
          onTabChange={(t) => setTab(t as LeaderboardTab)}
        />
      </div>

      {/* Content */}
      <ErrorBoundary fallbackTitle={t.leaderboard.fallbackTitle}>
        {loading ? (
          <div className="card space-y-4">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="flex items-center gap-4">
                <Skeleton width="2rem" height="2rem" className="rounded-full shrink-0" />
                <Skeleton className="flex-1" height="1rem" />
                <Skeleton width="4rem" height="1rem" />
                <Skeleton width="3rem" height="1rem" />
              </div>
            ))}
          </div>
        ) : error ? (
          <EmptyState
            title={t.leaderboard.error[tab].title}
            description={`${t.leaderboard.error[tab].description} ${error}`}
            icon={FiAlertTriangle}
            action={{ label: t.common.retry, onClick: refetch }}
          />
        ) : players.length === 0 ? (
          <EmptyState
            title={t.leaderboard.empty[tab].title}
            description={t.leaderboard.empty[tab].description}
            icon={FiAward}
            action={{ label: t.common.refresh, onClick: refetch }}
          />
        ) : (
          <div className="card">
            <LeaderboardTable
              players={players}
              currentUser={publicKey ?? undefined}
            />
          </div>
        )}
      </ErrorBoundary>
    </div>
  );
}
