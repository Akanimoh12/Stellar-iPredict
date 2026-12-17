-- Migration: 0032_markets_search_vector
-- Issue #1169: full-text search over market questions.
--
-- Adds a generated tsvector column derived from `question` (so it can never
-- drift from the stored text) and a GIN index over it. The search endpoint
-- (`GET /api/markets/search`) matches queries against this column with
-- `plainto_tsquery`, which is fed a sanitised, length-capped query string.

BEGIN;

ALTER TABLE markets
  ADD COLUMN search_vector tsvector
    GENERATED ALWAYS AS (to_tsvector('english', question)) STORED;

CREATE INDEX idx_markets_search_vector
  ON markets USING GIN (search_vector);
