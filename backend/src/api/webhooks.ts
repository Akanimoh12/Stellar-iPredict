import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";

export const WEBHOOK_EVENTS = ["market.resolved", "market.cancelled"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export function webhookSignature(payload: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(payload, "utf8").digest("hex")}`;
}

export function verifyWebhookSignature(payload: string, secret: string, signature: string): boolean {
  const actual = webhookSignature(payload, secret);
  const actualBuf = Buffer.from(actual);
  const suppliedBuf = Buffer.from(signature);
  return actualBuf.length === suppliedBuf.length && timingSafeEqual(actualBuf, suppliedBuf);
}

export const webhookRoutes: FastifyPluginAsync = async (server) => {
  const pool = server.hasDecorator("pool")
    ? (server as FastifyInstance & { pool: Pool }).pool
    : undefined;
  if (!pool) {
    server.post("/webhooks", async (_request, reply) =>
      reply.status(503).send({ error: "Database unavailable" }),
    );
    server.delete("/webhooks/:id", async (_request, reply) =>
      reply.status(503).send({ error: "Database unavailable" }),
    );
    server.get("/webhooks/:id/deliveries", async (_request, reply) =>
      reply.status(503).send({ error: "Database unavailable" }),
    );
    return;
  }

  server.post(
    "/webhooks",
    async (request, reply) => {
      const body = request.body as {
        url?: unknown;
        secret?: unknown;
        eventTypes?: unknown;
      };
      if (typeof body.url !== "string" || !/^https?:\/\//i.test(body.url)) {
        return reply.status(400).send({ error: "url must be an http(s) URL" });
      }
      if (!Array.isArray(body.eventTypes) ||
          body.eventTypes.length === 0 ||
          body.eventTypes.some((event) => !WEBHOOK_EVENTS.includes(event as WebhookEvent))) {
        return reply.status(400).send({ error: "eventTypes must contain supported webhook events" });
      }
      const secret = typeof body.secret === "string" && body.secret.length > 0
        ? body.secret
        : randomBytes(32).toString("base64url");
      const eventTypes = [...new Set(body.eventTypes as WebhookEvent[])];
      const result = await pool.query<{ id: string }>(
        `INSERT INTO webhook_subscriptions (url, secret, event_types)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [body.url, secret, eventTypes],
      );
      return reply.status(201).send({
        id: result.rows[0]?.id,
        url: body.url,
        secret,
        eventTypes,
      });
    },
  );

  server.delete<{ Params: { id: string } }>(
    "/webhooks/:id",
    async (request, reply) => {
      const result = await pool.query(
        "UPDATE webhook_subscriptions SET active = FALSE, updated_at = now() WHERE id = $1",
        [request.params.id],
      );
      return reply.status(result.rowCount ? 200 : 404).send(
        result.rowCount ? { deactivated: true } : { error: "Subscription not found" },
      );
    },
  );

  server.get<{ Params: { id: string } }>(
    "/webhooks/:id/deliveries",
    async (request, reply) => {
      const result = await pool.query(
        `SELECT id, event_type, status, attempts, next_attempt_at, response_status,
                last_error, delivered_at, created_at
         FROM webhook_deliveries
         WHERE subscription_id = $1
         ORDER BY created_at DESC
         LIMIT 100`,
        [request.params.id],
      );
      return reply.send({ deliveries: result.rows });
    },
  );
};
