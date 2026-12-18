-- Migration: 0033_referrals (down)
-- Issue #1173: drop the durable referral tables.


DROP TABLE IF EXISTS referral_earnings;
DROP TABLE IF EXISTS referrals;
