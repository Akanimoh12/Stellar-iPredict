-- Migration: 0032_markets_search_vector (down)
-- Issue #1169: roll back the full-text search column and its GIN index.

BEGIN;

DROP INDEX IF EXISTS idx_markets_search_vector;

ALTER TABLE markets
  DROP COLUMN IF EXISTS search_vector;
