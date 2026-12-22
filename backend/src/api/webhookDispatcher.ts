import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

const RETRY_BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000];
const MAX_ATTEMPTS = 5;

export function webhookSignature(payload: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(payload, "utf8").digest("hex")}`;
}

export function startWebhookDispatcher(server: FastifyInstance, pool: Pool, intervalMs = 10_000): () => void {
  let running = false;

  const dispatch = async () => {
    if (running) return;
    running = true;
    try {
      const due = await pool.query<{
        id: string;
        subscription_id: string;
        event_type: string;
        payload: unknown;
        url: string;
        secret: string;
        attempts: number;
      }>(
        `SELECT d.id, d.subscription_id, d.event_type, d.payload, d.attempts,
                s.url, s.secret
         FROM webhook_deliveries d
         JOIN webhook_subscriptions s ON s.id = d.subscription_id
         WHERE d.status = 'pending'
           AND d.next_attempt_at <= now()
           AND s.active
           AND s.disabled_at IS NULL
         ORDER BY d.next_attempt_at, d.id
         LIMIT 20`,
      );

      for (const delivery of due.rows) {
        const payload = JSON.stringify(delivery.payload);
        const attempt = delivery.attempts + 1;
        let responseStatus: number | undefined;
        let error: string | undefined;

        try {
          const response = await fetch(delivery.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Webhook-Event": delivery.event_type,
              "X-Webhook-Signature": webhookSignature(payload, delivery.secret),
            },
            body: payload,
            signal: AbortSignal.timeout(10_000),
          });
          responseStatus = response.status;
          if (!response.ok) error = `HTTP ${response.status}`;
        } catch (caught) {
          error = caught instanceof Error ? caught.message : String(caught);
        }

        if (!error) {
          await pool.query(
            `UPDATE webhook_deliveries
             SET status = 'succeeded', attempts = $2, response_status = $3,
                 delivered_at = now(), last_error = NULL, updated_at = now()
             WHERE id = $1`,
            [delivery.id, attempt, responseStatus],
          );
        } else if (attempt >= MAX_ATTEMPTS) {
          await pool.query(
            `UPDATE webhook_deliveries
             SET status = 'failed', attempts = $2, response_status = $3,
                 last_error = $4, updated_at = now()
             WHERE id = $1`,
            [delivery.id, attempt, responseStatus ?? null, error],
          );
          await pool.query(
            `UPDATE webhook_subscriptions
             SET failure_count = failure_count + 1,
                 active = FALSE, disabled_at = COALESCE(disabled_at, now()),
                 updated_at = now()
             WHERE id = $1`,
            [delivery.subscription_id],
          );
        } else {
          const backoff = RETRY_BACKOFF_MS[attempt - 1] ?? RETRY_BACKOFF_MS.at(-1)!;
          await pool.query(
            `UPDATE webhook_deliveries
             SET attempts = $2, response_status = $3, last_error = $4,
                 next_attempt_at = now() + ($5 * interval '1 millisecond'),
                 updated_at = now()
             WHERE id = $1`,
            [delivery.id, attempt, responseStatus ?? null, error, backoff],
          );
          await pool.query(
            "UPDATE webhook_subscriptions SET failure_count = failure_count + 1, updated_at = now() WHERE id = $1",
            [delivery.subscription_id],
          );
        }
      }
    } catch (caught) {
      server.log.error({ err: caught }, "Webhook dispatcher failed");
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void dispatch(), intervalMs);
  if (typeof timer === "object" && "unref" in timer) timer.unref();
  void dispatch();

  const stop = () => clearInterval(timer);
  server.addHook("onClose", async () => stop());
  return stop;
}
