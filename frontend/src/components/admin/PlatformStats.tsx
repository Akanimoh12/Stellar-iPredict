"use client";

import React, { useState, useEffect, useCallback } from "react";
import { getAccumulatedFees, getMarkets } from "@/services/market";
import { FiDollarSign, FiBarChart2, FiActivity } from "react-icons/fi";
import Spinner from "@/components/ui/Spinner";
import StatCard from "./StatCard";
import WithdrawFeesCard from "./WithdrawFeesCard";
import ResolverManagement from "./ResolverManagement";
import FeeRecipientCard from "./FeeRecipientCard";

interface PlatformData {
  accumulatedFees: number;
  totalMarkets: number;
  activeMarkets: number;
  resolvedMarkets: number;
  totalVolume: number;
}

export default function PlatformStats() {
  const [data, setData] = useState<PlatformData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [fees, markets] = await Promise.all([
        getAccumulatedFees(),
        getMarkets(),
      ]);

      const now = Math.floor(Date.now() / 1000);
      const active = markets.filter((m) => !m.resolved && !m.cancelled && m.endTime > now);
      const resolved = markets.filter((m) => m.resolved);
      const totalVolume = markets.reduce((sum, m) => sum + m.totalYes + m.totalNo, 0);

      setData({
        accumulatedFees: fees,
        totalMarkets: markets.length,
        activeMarkets: active.length,
        resolvedMarkets: resolved.length,
        totalVolume,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t.admin.loadStatsFailed);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);

  // The action cards stay mounted (only hidden) while stats reload, so their
  // input and transaction state survive the refresh that follows a withdrawal.
  return (
    <>
      {(loading || error || !data) && (
        <div className="card">
          <h3 className="font-heading font-semibold text-lg mb-4">Platform Stats</h3>
          {loading ? (
            <div className="flex justify-center py-8"><Spinner size="lg" /></div>
          ) : (
            <p className="text-sm text-accent-red">{error || "No data available"}</p>
          )}
        </div>
      )}

      {data && (
        <div className="space-y-5" hidden={loading || !!error}>
          {/* Stats grid */}
          <div className="card">
            <div className="flex items-center justify-between mb-5">
              <h3 className="font-heading font-semibold text-lg flex items-center gap-2">
                <FiBarChart2 className="w-5 h-5 text-primary-400" />
                Platform Stats
              </h3>
              <button onClick={fetchData} className="text-xs text-primary-400 hover:text-primary-300 transition-colors">
                Refresh
              </button>
            </div>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <StatCard icon={FiActivity} label="Active Markets" value={data.activeMarkets.toString()} color="text-accent-green" />
              <StatCard icon={FiBarChart2} label="Total Markets" value={data.totalMarkets.toString()} color="text-primary-400" />
              <StatCard icon={FiDollarSign} label="Total Volume" value={`${data.totalVolume.toFixed(2)} XLM`} color="text-slate-300" />
              <StatCard icon={FiDollarSign} label="Accumulated Fees" value={`${data.accumulatedFees.toFixed(4)} XLM`} color="text-amber-400" />
            </div>
          </div>

          <WithdrawFeesCard accumulatedFees={data.accumulatedFees} onWithdrawn={fetchData} />
          <ResolverManagement />
          <FeeRecipientCard />
        </div>
      )}
    </>
  );
}
