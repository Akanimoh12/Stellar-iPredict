import { parseEventPayload, type ReferralCreditedPayload } from "../schemas.js";
import { invalidateLeaderboardCache } from "../cache.js";
import type { DbClient, DecodedContractEvent, RedisClient } from "../types.js";
import { insertProcessedEvent } from "./idempotency.js";

export const REFERRAL_CREDITED_TOPIC = ["referral", "credited"] as const;

/**
 * Leaderboard points the registry's `credit` awards the referrer through
 * `add_bonus_pts` (contract: REFERRAL_BET_POINTS). Stored on the event as
 * `points` so the leaderboard-rebuild reducer replays the same delta.
 */
export const REFERRAL_CREDIT_POINTS = 3;

export function decodeReferralCreditedEvent(
  event: Pick<DecodedContractEvent, "topics" | "data">,
): ReferralCreditedPayload {
  const [domain, action] = event.topics;
  if (domain !== REFERRAL_CREDITED_TOPIC[0] || action !== REFERRAL_CREDITED_TOPIC[1]) {
    throw new Error(`Unexpected event topic: ${String(domain)}:${String(action)}`);
  }

  return parseEventPayload("referral_credited", event.data);
}

/**
 * Records a referral fee paid to a referrer (#1173).
 *
 * Mirrors the registry's bookkeeping in `credit`: when a referrer is paid, their
 * `ReferralEarnings` grows by `amount` and they get REFERRAL_BET_POINTS. A
 * credit with no referrer changed nothing on-chain for anyone's referral stats,
 * so it is not stored: as an event row it would also be misread by the
 * leaderboard rebuild, which credits any `referral*` event to its user.
 */
export async function handleReferralCreditedEvent(
  event: DecodedContractEvent,
  db: DbClient,
  redis: RedisClient,
): Promise<ReferralCreditedPayload> {
  const payload = decodeReferralCreditedEvent(event);
  if (!payload.referrer) return payload;

  const inserted = await insertProcessedEvent(db, {
    event,
    eventType: "referral_credited",
    actor: payload.referrer,
    payload: JSON.stringify({ ...payload, points: REFERRAL_CREDIT_POINTS }),
  });
  if (!inserted) return payload;

  await db.query(
    `INSERT INTO referral_earnings (referrer, total_stroops, credited_count, updated_at)
     VALUES ($1, $2::NUMERIC, 1, NOW())
     ON CONFLICT (referrer) DO UPDATE
     SET total_stroops = referral_earnings.total_stroops + EXCLUDED.total_stroops,
         credited_count = referral_earnings.credited_count + 1,
         updated_at = NOW()`,
    [payload.referrer, payload.amount],
  );

  await db.query(
    `INSERT INTO leaderboard (address, display_name, points, won_bets, lost_bets, updated_at)
     VALUES ($1, NULL, $2, 0, 0, NOW())
     ON CONFLICT (address) DO UPDATE
     SET points = leaderboard.points + EXCLUDED.points,
         updated_at = NOW()`,
    [payload.referrer, REFERRAL_CREDIT_POINTS],
  );

  await invalidateLeaderboardCache(redis);

  return payload;
}
