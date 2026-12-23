-- Migration: 0032_public_api_keys
-- Store only SHA-256 digests of issued third-party API keys.

BEGIN;

CREATE TABLE IF NOT EXISTS public_api_keys (
  id BIGSERIAL PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_public_api_keys_active
  ON public_api_keys (key_hash)
  WHERE revoked_at IS NULL;

COMMIT;
