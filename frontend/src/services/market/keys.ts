// ── Cache keys & TTLs for the market service ─────────────────────────────────

export const CACHE_MARKETS = "markets";
export const CACHE_MARKET = (id: number) => `market_${id}`;
export const CACHE_BET = (mId: number, addr: string) => `bet_${mId}_${addr}`;
export const CACHE_BETTORS = (id: number) => `bettors_${id}`;
export const CACHE_FEES = "accumulated_fees";

export const MARKET_TTL = 30_000;
export const BET_TTL = 15_000;
