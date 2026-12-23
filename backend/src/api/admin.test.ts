import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { Keypair } from "@stellar/stellar-sdk";
import type { Redis } from "ioredis";
import { createAdminRoutes } from "./admin.js";
import type { MaintenanceState } from "../lib/maintenance.js";
import type { Redis } from "ioredis";
import { AuditTrailManager } from "../lib/auditTrail.js";

function buildTestServer(
  maintenanceState: MaintenanceState,
  adminSecret?: string,
  redis?: Redis,
  auditManager?: AuditTrailManager,
): FastifyInstance {
  const app = Fastify({ logger: false });
  app.register(createAdminRoutes({ maintenanceState, adminSecret, redis, auditManager }));
  return app;
}

describe("Admin maintenance routes", () => {
  let app: FastifyInstance;
  let state: MaintenanceState;
  let redis: Redis;
  const admin = Keypair.random();
  const outsider = Keypair.random();

  beforeEach(() => {
    const entries = new Map<string, { value: string; expires: number }>();
    const get = (key: string) => {
      const entry = entries.get(key);
      if (!entry || entry.expires <= Date.now()) { entries.delete(key); return null; }
      return entry.value;
    };
    redis = {
      set: vi.fn(async (key: string, value: string, _ex: string, seconds: number) => {
        entries.set(key, { value, expires: Date.now() + seconds * 1000 });
        return "OK";
      }),
      get: vi.fn(async (key: string) => get(key)),
      eval: vi.fn(async (_script: string, _count: number, key: string) => {
        const result = get(key); entries.delete(key); return result;
      }),
    } as unknown as Redis;
    state = { getMode: vi.fn().mockResolvedValue("off"), setMode: vi.fn().mockResolvedValue(undefined) };
    app = Fastify({ logger: false });
    app.register(createAdminRoutes({ maintenanceState: state, redis, adminWallets: [admin.publicKey()], authDomain: "admin.example" }));
  });
  afterEach(async () => { await app.close(); vi.useRealTimers(); });

  async function challenge() {
    const response = await app.inject({ method: "POST", url: "/admin/auth/challenge", payload: { address: admin.publicKey() } });
    expect(response.statusCode).toBe(200);
    return response.json() as { challengeId: string; message: string };
  }

  async function signIn() {
    const c = await challenge();
    const signature = admin.sign(Buffer.from(c.message)).toString("base64");
    const response = await app.inject({ method: "POST", url: "/admin/auth/session", payload: { challengeId: c.challengeId, signature } });
    expect(response.statusCode).toBe(200);
    return { ...c, signature, token: response.json().token as string };
  }

  it("rejects missing tokens and non-allowlisted wallets", async () => {
    expect((await app.inject({ method: "GET", url: "/admin/maintenance" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/admin/auth/challenge", payload: { address: outsider.publicKey() } })).statusCode).toBe(401);
  });

  it("rejects signatures made by a different wallet", async () => {
    const c = await challenge();
    const signature = outsider.sign(Buffer.from(c.message)).toString("base64");
    expect((await app.inject({ method: "POST", url: "/admin/auth/session", payload: { challengeId: c.challengeId, signature } })).statusCode).toBe(401);
    expect(state.setMode).not.toHaveBeenCalled();
  });

  it("accepts a signed challenge once and permits an admin action", async () => {
    const auth = await signIn();
    const replay = await app.inject({ method: "POST", url: "/admin/auth/session", payload: { challengeId: auth.challengeId, signature: auth.signature } });
    expect(replay.statusCode).toBe(401);
    const result = await app.inject({ method: "PUT", url: "/admin/maintenance", headers: { authorization: `Bearer ${auth.token}` }, payload: { mode: "full" } });
    expect(result.statusCode).toBe(200);
    expect(state.setMode).toHaveBeenCalledWith("full");
  });

  it("rejects expired sessions and expired challenges", async () => {
    vi.useFakeTimers();
    const auth = await signIn();
    const c = await challenge();
    vi.advanceTimersByTime(301_000);
    const stale = await app.inject({ method: "GET", url: "/admin/maintenance", headers: { authorization: `Bearer ${auth.token}` } });
    expect(stale.statusCode).toBe(401);
    const expired = await app.inject({ method: "POST", url: "/admin/auth/session", payload: { challengeId: c.challengeId, signature: admin.sign(Buffer.from(c.message)).toString("base64") } });
    expect(expired.statusCode).toBe(401);
  });

  describe("POST /admin/cache/purge", () => {
    it("rejects an unknown prefix", async () => {
      app = buildTestServer(mockState, SECRET);
      await app.ready();

      const res = await app.inject({
        method: "POST",
        url: "/admin/cache/purge",
        headers: { authorization: `Bearer ${SECRET}` },
        payload: { prefix: "unknown" },
      });

      expect(res.statusCode).toBe(400);
    });

    it("purges with SCAN and writes an audit entry", async () => {
      const scan = vi.fn().mockResolvedValue(["0", ["ipredict:v1:markets:all"]]);
      const del = vi.fn().mockResolvedValue(1);
      const auditManager = new AuditTrailManager();
      app = buildTestServer(
        mockState,
        SECRET,
        { scan, del } as unknown as Redis,
        auditManager,
      );
      await app.ready();

      const res = await app.inject({
        method: "POST",
        url: "/admin/cache/purge",
        headers: { authorization: `Bearer ${SECRET}` },
        payload: { prefix: "markets" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ prefix: "markets", deleted: 1 });
      expect(scan).toHaveBeenCalled();
      expect(auditManager.getAllAuditEntries()).toHaveLength(1);
      expect(auditManager.getAllAuditEntries()[0]).toMatchObject({
        action: "purge",
        actor: "admin",
        targetId: "markets",
        entityType: "cache",
      });
    });
  });
});
