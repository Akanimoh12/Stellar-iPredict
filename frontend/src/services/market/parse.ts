import { stroopsToXlm } from "@/utils/stroops";
import type { Market, Bet, MarketCategory } from "@/types";

// ── Parse raw contract data into TS types ─────────────────────────────────────

const VALID_CATEGORIES: readonly MarketCategory[] = [
  "Crypto",
  "Sports",
  "Politics",
  "Entertainment",
  "Science",
  "Other",
];

const isMarketCategory = (value: string): value is MarketCategory =>
  (VALID_CATEGORIES as readonly string[]).includes(value);

export function parseCategory(raw: unknown): MarketCategory {
  if (typeof raw === "string" && isMarketCategory(raw)) {
    return raw;
  }
  // scValToNative may return { Crypto: undefined } or ["Crypto"] shape
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const key = Object.keys(raw as object)[0];
    if (key && isMarketCategory(key)) return key;
  }
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === "string") {
    const key = raw[0];
    if (isMarketCategory(key)) return key;
  }
  return "Other";
}

export interface RawMarket {
  id: number | bigint;
  question: string;
  image_url: string;
  category: unknown;
  end_time: number | bigint;
  total_yes: number | bigint;
  total_no: number | bigint;
  resolved: boolean;
  outcome: boolean;
  cancelled: boolean;
  creator: string;
  bet_count: number | bigint;
}

export function parseMarket(raw: RawMarket): Market {
  return {
    id: Number(raw.id),
    question: raw.question,
    imageUrl: raw.image_url,
    category: parseCategory(raw.category),
    endTime: Number(raw.end_time),
    totalYes: stroopsToXlm(BigInt(raw.total_yes)),
    totalNo: stroopsToXlm(BigInt(raw.total_no)),
    resolved: raw.resolved,
    outcome: raw.outcome,
    cancelled: raw.cancelled,
    creator: typeof raw.creator === "string" ? raw.creator : String(raw.creator),
    betCount: Number(raw.bet_count),
  };
}

export interface RawBet {
  amount: number | bigint;
  is_yes: boolean;
  claimed: boolean;
}

export function parseBet(raw: RawBet): Bet {
  return {
    amount: stroopsToXlm(BigInt(raw.amount)),
    isYes: raw.is_yes,
    claimed: raw.claimed,
  };
}
