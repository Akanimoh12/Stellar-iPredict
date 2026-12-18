-- Migration: 0033_referrals
-- Issue #1173: durable referral facts for GET /api/v1/profile/:address/referrals.
--
-- Referral counts and earnings must keep matching the referral registry's
-- `get_referral_count` / `get_earnings` for the lifetime of an account, but
-- rows in `events` are archived after 30 days and the archive is purged later
-- (0013, 0018). These two tables hold what the endpoint needs, are maintained
-- by the indexer as it processes `referral:registered` and `referral:credited`,
-- and are never subject to retention.


-- One row per registered user that named a referrer. A user registers once
-- (the contract rejects AlreadyRegistered), so `referee` is the key.
CREATE TABLE referrals (
  referee     CHAR(56) PRIMARY KEY,
  referrer    CHAR(56) NOT NULL,
  ledger_seq  BIGINT NOT NULL,
  joined_at   TIMESTAMP NOT NULL DEFAULT NOW(),
  CHECK (referee <> referrer)
);

-- Paged "who did I refer" lookups, newest first with a stable tiebreak.
CREATE INDEX idx_referrals_referrer_joined
  ON referrals (referrer, joined_at DESC, referee);

-- Running total of referral fees paid to each referrer, in stroops, exactly as
-- the registry accumulates `ReferralEarnings`.
CREATE TABLE referral_earnings (
  referrer        CHAR(56) PRIMARY KEY,
  total_stroops   NUMERIC(39,0) NOT NULL DEFAULT 0 CHECK (total_stroops >= 0),
  credited_count  INTEGER NOT NULL DEFAULT 0 CHECK (credited_count >= 0),
  updated_at      TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Backfill from whatever registration and credit events are still held, hot
-- or archived. Earlier history that was already purged cannot be recovered
-- here; replaying the chain through the indexer rebuilds it.
INSERT INTO referrals (referee, referrer, ledger_seq, joined_at)
SELECT DISTINCT ON (payload->>'user')
       payload->>'user', payload->>'referrer', ledger_seq, created_at
  FROM (
    SELECT payload, ledger_seq, created_at FROM events
     WHERE event_type = 'referral_registered'
    UNION ALL
    SELECT payload, ledger_seq, created_at FROM events_archive
     WHERE event_type = 'referral_registered'
  ) registered
 WHERE payload->>'referrer' IS NOT NULL
   AND payload->>'user' IS NOT NULL
   AND payload->>'user' <> payload->>'referrer'
 ORDER BY payload->>'user', ledger_seq ASC
ON CONFLICT (referee) DO NOTHING;

INSERT INTO referral_earnings (referrer, total_stroops, credited_count)
SELECT payload->>'referrer', SUM((payload->>'amount')::NUMERIC), COUNT(*)
  FROM (
    SELECT payload FROM events WHERE event_type = 'referral_credited'
    UNION ALL
    SELECT payload FROM events_archive WHERE event_type = 'referral_credited'
  ) credited
 WHERE payload->>'referrer' IS NOT NULL
 GROUP BY payload->>'referrer'
ON CONFLICT (referrer) DO NOTHING;
