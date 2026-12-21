import { MARKET_CONTRACT_ID } from "@/config/network";
import { simulateTransaction, getSimulationSource } from "@/services/soroban";
import * as cache from "@/services/cache";
import { getDisplayName } from "@/services/referral";
import { stroopsToXlm } from "@/utils/stroops";
import type { Market, Bet } from "@/types";
import { addressVal, u64Val } from "./args";
import {
  CACHE_BET,
  CACHE_BETTORS,
  CACHE_FEES,
  CACHE_MARKET,
  CACHE_MARKETS,
  BET_TTL,
  MARKET_TTL,
} from "./keys";
import { parseBet, parseMarket, type RawBet, type RawMarket } from "./parse";

// ── Concurrency limiter ───────────────────────────────────────────────────────

/** Run tasks in fixed-size parallel waves. O(n) calls, O(n) result space. */
async function batchAll<T>(
  tasks: (() => Promise<T>)[],
  concurrency = 5
): Promise<T[]> {
  const results: T[] = [];
  for (let i = 0; i < tasks.length; i += concurrency) {
    const batch = tasks.slice(i, i + concurrency).map((fn) => fn());
    results.push(...(await Promise.all(batch)));
  }
  return results;
}

// ── Read functions ────────────────────────────────────────────────────────────

export async function getMarket(marketId: number): Promise<Market | null> {
  try {
    return await cache.getOrSet(
      CACHE_MARKET(marketId),
      async () => {
        const raw = await simulateTransaction<RawMarket>(
          getSimulationSource(),
          MARKET_CONTRACT_ID,
          "get_market",
          [u64Val(marketId)]
        );
        return parseMarket(raw);
      },
      MARKET_TTL
    );
  } catch {
    return null;
  }
}

export async function getMarkets(signal?: AbortSignal): Promise<Market[]> {
  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw new DOMException("The market request was aborted", "AbortError");
    }
  };

  throwIfAborted();
  const cached = cache.get<Market[]>(CACHE_MARKETS);
  if (cached) {
    throwIfAborted();
    return cached;
  }

  // Wrap count fetch in its own try/catch so a bad RPC doesn't kill everything
  let total = 0;
  try {
    throwIfAborted();
    const count = await simulateTransaction<number | bigint>(
      getSimulationSource(),
      MARKET_CONTRACT_ID,
      "get_market_count",
      []
    );
    throwIfAborted();
    total = Number(count);
  } catch {
    throwIfAborted();
    // RPC unavailable or contract not deployed — return empty gracefully
    return [];
  }

  throwIfAborted();
  if (total === 0) return [];

  const tasks = Array.from({ length: total }, (_, i) => {
    const id = i + 1;
    return async () => {
      try {
        throwIfAborted();
        const raw = await simulateTransaction<RawMarket>(
          getSimulationSource(),
          MARKET_CONTRACT_ID,
          "get_market",
          [u64Val(id)]
        );
        throwIfAborted();
        return parseMarket(raw);
      } catch {
        throwIfAborted();
        return null;
      }
    };
  });

  // Concurrency 15 so a typical board (≤15 markets) loads in one parallel wave.
  const results = await batchAll(tasks, 15);
  throwIfAborted();
  const markets = results.filter((m): m is Market => m !== null);

  for (const m of markets) {
    cache.set(CACHE_MARKET(m.id), m, MARKET_TTL);
  }
  cache.set(CACHE_MARKETS, markets, MARKET_TTL);
  return markets;
}

export async function getBet(
  marketId: number,
  userAddress: string
): Promise<Bet | null> {
  try {
    return await cache.getOrSet(
      CACHE_BET(marketId, userAddress),
      async () => {
        const raw = await simulateTransaction<RawBet>(
          getSimulationSource(),
          MARKET_CONTRACT_ID,
          "get_bet",
          [u64Val(marketId), addressVal(userAddress)]
        );
        return parseBet(raw);
      },
      BET_TTL
    );
  } catch {
    return null;
  }
}

export async function getMarketBettors(marketId: number): Promise<string[]> {
  try {
    return await cache.getOrSet(
      CACHE_BETTORS(marketId),
      () =>
        simulateTransaction<string[]>(
          getSimulationSource(),
          MARKET_CONTRACT_ID,
          "get_market_bettors",
          [u64Val(marketId)]
        ),
      MARKET_TTL
    );
  } catch {
    return [];
  }
}

export async function getAccumulatedFees(): Promise<number> {
  // getOrSet caches every result, including 0, so we don't re-fetch a legitimate
  // zero on every call the way a truthiness check on `get()` would.
  try {
    return await cache.getOrSet(
      CACHE_FEES,
      async () => {
        const raw = await simulateTransaction<number | bigint>(
          getSimulationSource(),
          MARKET_CONTRACT_ID,
          "get_accumulated_fees",
          []
        );
        return stroopsToXlm(BigInt(raw));
      },
      MARKET_TTL
    );
  } catch {
    return 0;
  }
}

/**
 * Number of bets a user has placed on a market. The contract rejects further
 * bets once this reaches `MAX_BETS_PER_USER`. Returns 0 if it cannot be read, in
 * which case the contract remains the authority.
 */
export async function getUserBetCount(
  marketId: number,
  userAddress: string
): Promise<number> {
  try {
    const raw = await simulateTransaction<number | bigint>(
      getSimulationSource(),
      MARKET_CONTRACT_ID,
      "get_user_bet_count",
      [u64Val(marketId), addressVal(userAddress)]
    );
    return Number(raw);
  } catch {
    return 0;
  }
}

/** Fetch the gross bet amount (pre-fee) for a user on a cancelled market. */
export async function getBetGross(
  marketId: number,
  userAddress: string
): Promise<number> {
  try {
    const raw = await simulateTransaction<number | bigint>(
      getSimulationSource(),
      MARKET_CONTRACT_ID,
      "get_bet_gross",
      [u64Val(marketId), addressVal(userAddress)]
    );
    return stroopsToXlm(BigInt(raw));
  } catch {
    return 0;
  }
}

export async function resolveDisplayNames(
  addresses: string[]
): Promise<Map<string, string>> {
  const nameMap = new Map<string, string>();
  const tasks = addresses.map((addr) => async () => {
    try {
      const name = await getDisplayName(addr);
      nameMap.set(addr, name || addr);
    } catch {
      nameMap.set(addr, addr);
    }
  });
  await batchAll(tasks, 5);
  return nameMap;
}
