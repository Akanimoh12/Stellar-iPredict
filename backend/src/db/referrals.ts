import type { Queryable } from "./markets.js";
import { stroopsToXlm } from "../lib/amount.js";

/**
 * Indexed referral data (#1173), read from the durable `referrals` and
 * `referral_earnings` tables (migration 0033) the indexer maintains from
 * `referral:registered` and `referral:credited` events.
 *
 * `referralCount` mirrors the registry's `get_referral_count` (incremented once
 * per registration that names the referrer) and `totalEarningsStroops` mirrors
 * `get_earnings` (the sum of credited referral fees, in stroops).
 */

export interface ReferredAddress {
  address: string;
  joined_at: Date;
}

export interface ReferralStats {
  referralCount: number;
  /** Lifetime referral fees in XLM, 7 decimal places. */
  totalEarnings: string;
  /** The same total in stroops, as `get_earnings` returns it. */
  totalEarningsStroops: string;
  referrals: ReferredAddress[];
  page: number;
  limit: number;
  totalPages: number;
}

export async function getReferralStats(
  db: Queryable,
  referrer: string,
  page: number,
  limit: number,
): Promise<ReferralStats> {
  const offset = (page - 1) * limit;

  const [countResult, earningsResult, listResult] = await Promise.all([
    db.query<{ total: number }>(
      `SELECT COUNT(*)::INT AS total FROM referrals WHERE referrer = $1`,
      [referrer],
    ),
    db.query<{ total_stroops: string }>(
      `SELECT total_stroops::TEXT AS total_stroops FROM referral_earnings WHERE referrer = $1`,
      [referrer],
    ),
    db.query<{ address: string; joined_at: Date }>(
      `SELECT referee AS address, joined_at
         FROM referrals
        WHERE referrer = $1
        ORDER BY joined_at DESC, referee ASC
        LIMIT $2 OFFSET $3`,
      [referrer, limit, offset],
    ),
  ]);

  const referralCount = Number(countResult.rows[0]?.total ?? 0);
  const totalEarningsStroops = earningsResult.rows[0]?.total_stroops ?? "0";

  return {
    referralCount,
    totalEarnings: stroopsToXlm(totalEarningsStroops),
    totalEarningsStroops,
    referrals: listResult.rows.map((row) => ({
      address: row.address.trim(),
      joined_at: row.joined_at,
    })),
    page,
    limit,
    totalPages: Math.ceil(referralCount / limit),
  };
}
