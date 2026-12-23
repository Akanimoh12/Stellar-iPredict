import type { FastifyPluginAsync } from "fastify";
import type { Redis } from "ioredis";
import { createHash, randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { MaintenanceState, MaintenanceMode } from "../lib/maintenance.js";
import type { Redis } from "ioredis";
import { timingSafeEqual } from "node:crypto";
import {
  isAllowedCachePurgePrefix,
  purgeCacheByPrefix,
  type RedisScanner,
} from "../cache/invalidate.js";
import { AuditTrailManager, auditTrailManager } from "../lib/auditTrail.js";

const CHALLENGE_TTL = 120;
const SESSION_TTL = 300;
const CONSUME = "local v=redis.call('GET',KEYS[1]); if v then redis.call('DEL',KEYS[1]) end; return v";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const randomId = () => randomBytes(32).toString("hex");

export interface AdminRoutesOptions {
  maintenanceState: MaintenanceState;
  adminSecret?: string;
  redis?: Redis;
  auditManager?: AuditTrailManager;
  operatorIdentity?: string;
}

export const createAdminRoutes = (options: AdminRoutesOptions): FastifyPluginAsync => {
  const allowed = new Set(options.adminWallets);
  if (!options.authDomain || options.authDomain.length > 255 || /[\r\n]/.test(options.authDomain)) {
    throw new Error("ADMIN_AUTH_DOMAIN must be a non-empty single-line deployment identifier");
  }
  if (!allowed.size || [...allowed].some((key) => !StrKey.isValidEd25519PublicKey(key))) {
    throw new Error("ADMIN_WALLETS must contain valid Stellar public keys");
  }
  return async (server) => {
    const hidden = { schema: { hide: true } };
    server.post<{ Body: { address?: unknown } }>("/admin/auth/challenge", hidden, async (request, reply) => {
      const address = request.body?.address;
      if (typeof address !== "string" || !allowed.has(address)) {
        return reply.status(401).send({ error: "Unauthorized" });
      }
      const id = randomId();
      const expiresAt = new Date(Date.now() + CHALLENGE_TTL * 1000).toISOString();
      const message = `iPredict admin authentication\nDomain: ${options.authDomain}\nAccount: ${address}\nNonce: ${id}\nExpires: ${expiresAt}`;
      await options.redis.set(`admin:challenge:${id}`, JSON.stringify({ address, message }), "EX", CHALLENGE_TTL);
      return reply.header("Cache-Control", "no-store").send({ challengeId: id, message, expiresAt });
    });

    server.post<{ Body: { challengeId?: unknown; signature?: unknown } }>("/admin/auth/session", hidden, async (request, reply) => {
      const { challengeId, signature } = request.body ?? {};
      if (typeof challengeId !== "string" || !/^[a-f0-9]{64}$/.test(challengeId) ||
          typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) {
        return reply.status(401).send({ error: "Unauthorized" });
      }
      const raw = await options.redis.eval(CONSUME, 1, `admin:challenge:${challengeId}`);
      if (typeof raw !== "string") return reply.status(401).send({ error: "Unauthorized" });
      const challenge = JSON.parse(raw) as { address: string; message: string };
      const sig = Buffer.from(signature, "base64");
      if (!allowed.has(challenge.address) || sig.length !== 64 ||
          !Keypair.fromPublicKey(challenge.address).verify(Buffer.from(challenge.message, "utf8"), sig)) {
        return reply.status(401).send({ error: "Unauthorized" });
      }
      const token = randomId();
      await options.redis.set(`admin:session:${digest(token)}`, challenge.address, "EX", SESSION_TTL);
      request.log.info({ event: "admin_session_created", actor: challenge.address }, "Admin session created");
      return reply.header("Cache-Control", "no-store").send({ token, expiresIn: SESSION_TTL });
    });

    async function authenticate(header: string | undefined): Promise<string | null> {
      const match = /^Bearer ([a-f0-9]{64})$/i.exec(header ?? "");
      if (!match) return null;
      const actor = await options.redis.get(`admin:session:${digest(match[1])}`);
      return actor && allowed.has(actor) ? actor : null;
    }

    server.get("/admin/maintenance", hidden, async (request, reply) => {
      const actor = await authenticate(request.headers.authorization);
      if (!actor) return reply.status(401).send({ error: "Unauthorized" });
      request.log.info({ event: "admin_action", actor, action: "read_maintenance" }, "Admin action");
      return { mode: await options.maintenanceState.getMode() };
    });

    server.put<{ Body: { mode?: MaintenanceMode } }>("/admin/maintenance", hidden, async (request, reply) => {
      const actor = await authenticate(request.headers.authorization);
      if (!actor) return reply.status(401).send({ error: "Unauthorized" });
      const mode = request.body?.mode;
      request.log.info({ event: "admin_action", actor, action: "set_maintenance", mode }, "Admin action");
      if (!mode || !["off", "read_only", "full"].includes(mode)) {
        return reply.status(400).send({ error: "Bad Request", message: 'mode must be one of: "off", "read_only", "full"' });
      }
    );

    const purgeCache = async (prefix: unknown) => {
      if (typeof prefix !== "string" || !isAllowedCachePurgePrefix(prefix)) {
        return {
          statusCode: 400,
          body: { error: "Bad Request", message: "Unknown cache purge prefix" },
        };
      }
      if (!options.redis) {
        return {
          statusCode: 503,
          body: { error: "Service Unavailable", message: "Redis is unavailable" },
        };
      }

      const deleted = await purgeCacheByPrefix(
        options.redis as unknown as RedisScanner,
        prefix,
      );
      const actor = options.operatorIdentity ?? "admin";
      (options.auditManager ?? auditTrailManager).recordAdminAudit(
        {
          action: "purge",
          actor,
          targetId: prefix,
          entityType: "cache",
          timestamp: new Date(),
          metadata: { prefix, deleted },
        },
        server.log,
      );

      return { statusCode: 200, body: { prefix, deleted } };
    };

    // POST /admin/cache/purge — delete keys below an allow-listed prefix.
    server.post<{ Body: { prefix?: string } }>(
      "/admin/cache/purge",
      async (request, reply) => {
        if (!authenticate(request.headers.authorization)) {
          return reply.status(401).send({ error: "Unauthorized" });
        }
        const result = await purgeCache(request.body?.prefix);
        return reply.status(result.statusCode).send(result.body);
      },
    );
  };
};
