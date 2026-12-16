import { rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { MARKET_CONTRACT_ID } from "@/config/network";
import { getSorobanServer } from "@/services/soroban";
import type { MarketEvent } from "@/types";

// ── Event type names emitted by the PredictionMarket contract ─────────────────

const EVENT_TYPES = [
  "bet_placed",
  "market_resolved",
  "market_cancelled",
  "reward_claimed",
  "fees_withdrawn",
] as const;

type ContractEventType = (typeof EVENT_TYPES)[number];

function isKnownEventType(s: string): s is ContractEventType {
  return (EVENT_TYPES as readonly string[]).includes(s);
}

// ── Exact integer conversion for on-chain values ──────────────────────────────

/**
 * Coerce an on-chain integer to bigint without rounding. Accepts bigint (what
 * scValToNative returns for u64/i128), safe integer numbers, and decimal
 * strings. Anything else throws, so the event is dropped instead of misread.
 * O(len) time, O(1) extra space.
 */
function toExactBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  throw new TypeError(`Expected an exact integer, got ${typeof value}`);
}

/**
 * Convert an on-chain u64 id or count to a JS number. Throws RangeError when
 * the value is above Number.MAX_SAFE_INTEGER, where Number would silently round.
 */
function toSafeNumber(value: unknown): number {
  const big = toExactBigInt(value);
  if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < BigInt(-Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`Value ${big} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return Number(big);
}

// ── Parse a single event response into MarketEvent ────────────────────────────

function parseEventResponse(
  event: rpc.Api.EventResponse
): MarketEvent | null {
  try {
    // Topics: [event_name, ...params]
    const topics = event.topic.map((t: xdr.ScVal) => scValToNative(t));
    const eventName = String(topics[0]);

    if (!isKnownEventType(eventName)) return null;

    const data = scValToNative(event.value);
    const timestamp = new Date(event.ledgerClosedAt).getTime();

    switch (eventName) {
      case "bet_placed":
        return {
          type: "bet_placed",
          marketId: toSafeNumber(topics[1] ?? data?.market_id ?? 0),
          user: String(topics[2] ?? data?.user ?? ""),
          amount: toExactBigInt(data?.amount ?? data?.net_amount ?? 0),
          timestamp,
          txHash: event.txHash,
        };

      case "market_resolved":
        return {
          type: "market_resolved",
          marketId: toSafeNumber(topics[1] ?? data?.market_id ?? 0),
          user: "", // resolved by admin, no specific user
          timestamp,
          txHash: event.txHash,
        };

      case "market_cancelled":
        return {
          type: "market_cancelled",
          marketId: toSafeNumber(topics[1] ?? data?.market_id ?? 0),
          user: "",
          timestamp,
          txHash: event.txHash,
        };

      case "reward_claimed":
        return {
          type: "reward_claimed",
          marketId: toSafeNumber(topics[1] ?? data?.market_id ?? 0),
          user: String(topics[2] ?? data?.user ?? ""),
          amount: toExactBigInt(data?.payout_xlm ?? data?.payout ?? 0),
          timestamp,
          txHash: event.txHash,
        };

      case "fees_withdrawn":
        return {
          type: "fees_withdrawn",
          marketId: 0,
          user: String(topics[1] ?? data?.admin ?? ""),
          amount: toExactBigInt(data?.amount ?? 0),
          timestamp,
          txHash: event.txHash,
        };

      default:
        return null;
    }
  } catch {
    return null;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Poll for market events starting from a given ledger sequence.
 * Parses bet_placed, market_resolved, reward_claimed, market_cancelled,
 * and fees_withdrawn events from the PredictionMarket contract.
 *
 * @param startLedger — Ledger sequence to start from. If omitted, fetches
 *   from ~5 minutes ago (approx 60 ledgers back at 5s/ledger).
 * @returns Array of parsed MarketEvent objects, newest first.
 */
export async function pollMarketEvents(
  startLedger?: number
): Promise<MarketEvent[]> {
  const server = getSorobanServer();

  try {
    // Default to ~60 ledgers back if no start specified
    let ledger = startLedger;
    if (!ledger) {
      const latest = await server.getLatestLedger();
      ledger = Math.max(latest.sequence - 60, 1);
    }

    const response = await server.getEvents({
      startLedger: ledger,
      filters: [
        {
          type: "contract",
          contractIds: [MARKET_CONTRACT_ID],
          topics: [["*"]], // match all topics from this contract
        },
      ],
      limit: 100,
    });

    const events: MarketEvent[] = [];
    for (const raw of response.events) {
      const parsed = parseEventResponse(raw);
      if (parsed) events.push(parsed);
    }

    // Return newest first
    return events.reverse();
  } catch {
    return [];
  }
}
