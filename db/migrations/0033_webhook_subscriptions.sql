-- Migration: 0033_webhook_subscriptions
-- Store webhook subscriptions and durable delivery attempts.

BEGIN;

CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  event_types TEXT[] NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  failure_count INTEGER NOT NULL DEFAULT 0,
  disabled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_webhook_subscriptions_url_http
    CHECK (url ~* '^https?://')
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id BIGSERIAL PRIMARY KEY,
  subscription_id BIGINT NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  response_status INTEGER,
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_webhook_delivery_status CHECK (status IN ('pending', 'succeeded', 'failed'))
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_pending
  ON webhook_deliveries (next_attempt_at, id)
  WHERE status = 'pending';

CREATE OR REPLACE FUNCTION enqueue_market_webhook_deliveries()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  event_name TEXT;
BEGIN
  IF OLD.resolved IS DISTINCT FROM NEW.resolved AND NEW.resolved THEN
    event_name := 'market.resolved';
  ELSIF OLD.cancelled IS DISTINCT FROM NEW.cancelled AND NEW.cancelled THEN
    event_name := 'market.cancelled';
  ELSE
    RETURN NEW;
  END IF;

  INSERT INTO webhook_deliveries (subscription_id, event_type, payload)
  SELECT s.id, event_name,
         jsonb_build_object(
           'event', event_name,
           'marketId', NEW.id,
           'outcome', NEW.outcome,
           'resolved', NEW.resolved,
           'cancelled', NEW.cancelled,
           'occurredAt', to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
         )
  FROM webhook_subscriptions s
  WHERE s.active
    AND s.disabled_at IS NULL
    AND event_name = ANY(s.event_types);

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enqueue_market_webhook_deliveries ON markets;
CREATE TRIGGER trg_enqueue_market_webhook_deliveries
AFTER UPDATE OF resolved, cancelled, outcome ON markets
FOR EACH ROW EXECUTE FUNCTION enqueue_market_webhook_deliveries();

COMMIT;
