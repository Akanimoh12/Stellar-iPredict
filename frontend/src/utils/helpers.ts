import { locale, t } from "@/i18n";

// ── Pure Utility Functions ────────────────────────────────────────────────────

// Intl formatters are costly to build, so each digit range is created once.
const numberFormats = new Map<string, Intl.NumberFormat>();

/**
 * Format a number for the active locale. Decimal strings are formatted exactly.
 * O(d) time in the digit count; O(1) space (bounded formatter cache).
 */
export function formatNumber(
  value: number | bigint | Intl.StringNumericLiteral,
  minDigits = 0,
  maxDigits = Math.max(minDigits, 3)
): string {
  const key = `${minDigits}:${maxDigits}`;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, {
      minimumFractionDigits: minDigits,
      maximumFractionDigits: maxDigits,
    });
    numberFormats.set(key, format);
  }
  return format.format(value);
}

/**
 * Convert stroops (bigint) to human-readable XLM string, exact to 1 stroop.
 * Example: 12345678900n → "1,234.56789 XLM" (en)
 */
export function formatXLM(stroops: bigint): string {
  return `${formatNumber(`${stroops}E-7` as Intl.StringNumericLiteral, 0, 7)} XLM`;
}

/**
 * Format a number (already in XLM units) with up to 2 decimal places.
 * Example: 12.5 → "12.5 XLM" (en)
 */
export function displayXLM(xlm: number): string {
  return `${formatNumber(xlm, 0, 2)} XLM`;
}

/**
 * Truncate a Stellar address for display.
 * Example: "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567" → "GABC...4567"
 */
export function truncateAddress(addr: string): string {
  if (!addr || addr.length <= 10) return addr;
  return `${addr.slice(0, 4)}...${addr.slice(-4)}`;
}

// Strict decimal: digits, an optional "." and more digits — nothing else.
// parseFloat("12abc") === 12 and parseFloat("1e3") === 1000, silently accepting
// garbage and exponent notation; this format must match the ENTIRE string.
const STRICT_DECIMAL_RE = /^\d+(\.\d+)?$/;

/**
 * Parse a decimal amount string strictly. Returns NaN for anything that isn't
 * plain digits with an optional decimal point — no exponents, signs, or
 * trailing/leading garbage (e.g. "1e3", "12abc", "-5", "").
 */
export function parseStrictAmount(value: string): number {
  const trimmed = value.trim();
  if (!STRICT_DECIMAL_RE.test(trimmed)) return NaN;
  return Number(trimmed);
}

/**
 * Validate a bet amount string against constraints.
 * - Must be a valid positive number in plain decimal form
 * - Must be >= 1 (XLM minimum)
 * - Must not exceed the user's balance
 */
export function isValidAmount(amount: string, balance: number): boolean {
  const parsed = parseStrictAmount(amount);
  if (isNaN(parsed) || parsed < 1) return false;
  return parsed <= balance;
}

/**
 * Return a human-readable "time until" string from a Unix timestamp.
 * Example: timestamp 2 days from now → "2d 14h 32m"
 */
export function timeUntil(timestamp: number): string {
  const now = Math.floor(Date.now() / 1000);
  const diff = timestamp - now;

  if (diff <= 0) return t.status.ended;

  const days = Math.floor(diff / 86400);
  const hours = Math.floor((diff % 86400) / 3600);
  const minutes = Math.floor((diff % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;

  const seconds = diff;
  return `${seconds}s`;
}

const dateFormat = new Intl.DateTimeFormat(locale, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const timeFormat = new Intl.DateTimeFormat(locale, { timeStyle: "medium" });

/**
 * Format a Unix timestamp to a locale-aware date string.
 */
export function formatDate(timestamp: number): string {
  return dateFormat.format(timestamp * 1000);
}

/**
 * Format a Unix timestamp to a locale-aware time of day.
 */
export function formatTime(timestamp: number): string {
  return timeFormat.format(timestamp * 1000);
}

/**
 * Calculate a winner's payout from a prediction market.
 *
 * payout = (userNetBet / winningSideTotal) × totalPool
 *
 * All values in XLM (not stroops).
 */
export function calculatePayout(
  userNetBet: number,
  winningSideTotal: number,
  totalPool: number
): number {
  if (winningSideTotal <= 0) return 0;
  return (userNetBet / winningSideTotal) * totalPool;
}

/**
 * Calculate YES/NO odds percentages from net totals.
 * Returns { yesPercent, noPercent } — each 0-100.
 */
export function calculateOdds(
  totalYes: number,
  totalNo: number
): { yesPercent: number; noPercent: number } {
  const total = totalYes + totalNo;
  if (total <= 0) return { yesPercent: 50, noPercent: 50 };

  const yesPercent = Math.round((totalYes / total) * 100);
  return { yesPercent, noPercent: 100 - yesPercent };
}

/**
 * Convert basis points to a percentage string.
 * Example: 200 → "2%", 150 → "1.5%"
 */
export function bpsToPercent(bps: number): string {
  return `${formatNumber(bps / 100, 0, 2)}%`;
}

/**
 * Build a Stellar Expert explorer URL.
 * Defaults to "public" (mainnet). Pass "testnet" for testnet links.
 */
export function explorerUrl(
  type: "tx" | "account" | "contract",
  id: string,
  network: "public" | "testnet" = "public"
): string {
  const base = `https://stellar.expert/explorer/${network}`;
  switch (type) {
    case "tx":
      return `${base}/tx/${id}`;
    case "account":
      return `${base}/account/${id}`;
    case "contract":
      return `${base}/contract/${id}`;
    default:
      return `${base}`;
  }
}
