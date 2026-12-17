import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

// The route reads env at module-eval for some values and at call-time for
// others. We set a stable allowlist + upstream before importing the handler.
vi.stubEnv("ALLOWED_ORIGINS", "https://ipredict-stellar.vercel.app");
vi.stubEnv("SOROBAN_RPC_URL", "https://private.example/rpc"); // writes
vi.stubEnv("PUBLIC_RPC_URL", "https://public.example/rpc"); // reads
// Force the production code-path for origin checks (dev allows localhost).
vi.stubEnv("NODE_ENV", "production");

// Import after env is set.
import { POST, GET } from "@/app/api/rpc/route";

const ALLOWED = "https://ipredict-stellar.vercel.app";

function makeReq(body: unknown, origin?: string): NextRequest {
  return new NextRequest("https://ipredict-stellar.vercel.app/api/rpc", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin ? { origin } : {}),
      "x-vercel-forwarded-for": `10.0.0.${Math.floor(Math.random() * 250) + 1}`,
    },
    body: JSON.stringify(body),
  });
}

function mockUpstream(result: unknown) {
  const fetchMock = vi.fn().mockResolvedValue({
    text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result }),
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RPC proxy — security", () => {
  it("rejects request bodies larger than the proxy limit", async () => {
    mockUpstream({});
    const oversized = new NextRequest("https://ipredict-stellar.vercel.app/api/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "20000",
        origin: ALLOWED,
        "x-vercel-forwarded-for": "10.2.2.2",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger", params: "x" }),
    });
    const res = await POST(oversized);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Request body too large" });
  });

  it("rejects a disallowed origin with 403", async () => {
    mockUpstream({});
    const res = await POST(
      makeReq({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }, "https://evil.example")
    );
    expect(res.status).toBe(403);
  });

  it("accepts a request from the allowed origin", async () => {
    mockUpstream({ sequence: 123 });
    const res = await POST(
      makeReq({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }, ALLOWED)
    );
    expect(res.status).toBe(200);
  });

  it("blocks a non-allowlisted RPC method", async () => {
    mockUpstream({});
    const res = await POST(
      makeReq({ jsonrpc: "2.0", id: 1, method: "dangerousAdminMethod" }, ALLOWED)
    );
    expect(res.status).toBe(403);
  });

  it("rejects GET", async () => {
    const res = await GET();
    expect(res.status).toBe(405);
  });

  it("rejects invalid JSON body", async () => {
    const req = new NextRequest("https://ipredict-stellar.vercel.app/api/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED, "x-vercel-forwarded-for": "10.1.1.1" },
      body: "{not json",
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });
});

describe("RPC proxy — read caching / collapsing", () => {
  it("serves a second identical read from cache (one upstream call)", async () => {
    const fetchMock = mockUpstream({ latestLedger: 7 });

    const body = { jsonrpc: "2.0", id: 1, method: "getLedgerEntries", params: { keys: ["abc"] } };

    const r1 = await POST(makeReq(body, ALLOWED));
    const r2 = await POST(makeReq(body, ALLOWED));

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    // Only ONE upstream fetch for two identical reads within the TTL window.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r2.headers.get("x-rpc-cache")).toBe("HIT");
  });

  it("does NOT cache writes (sendTransaction always forwarded)", async () => {
    const fetchMock = mockUpstream({ status: "PENDING" });

    const body = { jsonrpc: "2.0", id: 1, method: "sendTransaction", params: { tx: "AAA" } };
    await POST(makeReq(body, ALLOWED));
    await POST(makeReq(body, ALLOWED));

    // Each write hits upstream — never collapsed.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("RPC proxy — rate limiting", () => {
  /** Same-IP requests, so they all land in one rate-limit window. */
  function makeReqFromIp(ip: string): NextRequest {
    return new NextRequest("https://ipredict-stellar.vercel.app/api/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ALLOWED,
        "x-vercel-forwarded-for": ip,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
    });
  }

  it("blocks a single IP past the per-window budget and tells it when to retry", async () => {
    mockUpstream({ sequence: 1 });
    const ip = "203.0.113.77"; // unique to this case — limiter state is module-level

    // 60 requests / 10s is the configured budget.
    for (let i = 0; i < 60; i++) {
      expect((await POST(makeReqFromIp(ip))).status).toBe(200);
    }

    const blocked = await POST(makeReqFromIp(ip));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("x-ratelimit-limit")).toBe("60");
    expect(blocked.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);

    // Budgets are per-IP: another client is unaffected.
    expect((await POST(makeReqFromIp("203.0.113.78"))).status).toBe(200);
  });

  it("does not trust a caller-supplied x-forwarded-for value", async () => {
    mockUpstream({ sequence: 1 });
    const trustedIp = "203.0.113.90";

    for (let i = 0; i < 60; i++) {
      const req = new NextRequest("https://ipredict-stellar.vercel.app/api/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ALLOWED,
          "x-vercel-forwarded-for": trustedIp,
          "x-forwarded-for": `198.51.100.${i}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "getLatestLedger" }),
      });
      expect((await POST(req)).status).toBe(200);
    }

    const blocked = new NextRequest("https://ipredict-stellar.vercel.app/api/rpc", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ALLOWED,
        "x-vercel-forwarded-for": trustedIp,
        "x-forwarded-for": "198.51.100.255",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 61, method: "getLatestLedger" }),
    });
    expect((await POST(blocked)).status).toBe(429);
  });
});

describe("RPC proxy — read/write routing", () => {
  it("routes reads to the PUBLIC rpc", async () => {
    const fetchMock = mockUpstream({ ok: true });
    await POST(makeReq({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: { x: 1 } }, ALLOWED));
    expect(fetchMock).toHaveBeenCalledWith(
      "https://public.example/rpc",
      expect.anything()
    );
  });

  it("routes writes to the PRIVATE rpc", async () => {
    const fetchMock = mockUpstream({ status: "PENDING" });
    await POST(makeReq({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: { tx: "Z" } }, ALLOWED));
    expect(fetchMock).toHaveBeenCalledWith(
      "https://private.example/rpc",
      expect.anything()
    );
  });
});

describe("RPC proxy — batch requests", () => {
  const call = (id: unknown, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, params });

  function makeBatch(entries: unknown[], ip: string): NextRequest {
    return new NextRequest("https://ipredict-stellar.vercel.app/api/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ALLOWED, "x-vercel-forwarded-for": ip },
      body: JSON.stringify(entries),
    });
  }

  it("routes each entry to the right upstream and keeps ids and order", async () => {
    const fetchMock = mockUpstream({ ok: true });
    const res = await POST(
      makeBatch([call("a", "getLedgerEntries", ["route"]), call(7, "sendTransaction", { tx: "B" })], "198.18.0.1")
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { jsonrpc: "2.0", id: "a", result: { ok: true } },
      { jsonrpc: "2.0", id: 7, result: { ok: true } },
    ]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://public.example/rpc",
      "https://private.example/rpc",
    ]);
  });

  it("collapses identical reads inside one batch", async () => {
    const fetchMock = mockUpstream({ n: 1 });
    const res = await POST(
      makeBatch([call(1, "getLedgerEntries", ["same"]), call(2, "getLedgerEntries", ["same"])], "198.18.0.2")
    );

    expect((await res.json()).map((r: { id: number }) => r.id)).toEqual([1, 2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports bad entries individually without failing or forwarding them", async () => {
    const fetchMock = mockUpstream({ ok: true });
    const res = await POST(
      makeBatch([call(1, "dangerousAdminMethod"), null, 5, call(2, "getTransaction", { hash: "x" })], "198.18.0.3")
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not allowed: dangerousAdminMethod" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
      { jsonrpc: "2.0", id: 2, result: { ok: true } },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("isolates an upstream failure to its own entry", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new Error("connect ECONNREFUSED private.example"))
        .mockResolvedValueOnce({ text: async () => "<html>502</html>" })
        .mockResolvedValueOnce({ text: async () => JSON.stringify({ jsonrpc: "2.0", id: 0, result: "ok" }) })
    );
    const res = await POST(
      makeBatch([1, 2, 3].map((id) => call(id, "getTransaction", { hash: String(id) })), "198.18.0.4")
    );

    const error = { code: -32603, message: "Upstream RPC error" };
    expect(await res.json()).toEqual([
      { jsonrpc: "2.0", id: 1, error },
      { jsonrpc: "2.0", id: 2, error },
      { jsonrpc: "2.0", id: 3, result: "ok" },
    ]);
  });

  it("does not answer notifications", async () => {
    mockUpstream({ ok: true });
    const notification = { jsonrpc: "2.0", method: "getTransaction" };

    const mixed = await POST(makeBatch([notification, call(1, "getTransaction")], "198.18.0.5"));
    expect(await mixed.json()).toHaveLength(1);

    expect((await POST(makeBatch([notification], "198.18.0.5"))).status).toBe(204);
  });

  it("rejects empty and oversized batches without calling upstream", async () => {
    const fetchMock = mockUpstream({});
    const oversized = Array.from({ length: 21 }, (_, i) => call(i, "getLatestLedger"));
    for (const entries of [[], oversized]) {
      const res = await POST(makeBatch(entries, "198.18.0.6"));
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe(-32600);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("charges every entry against the per-IP budget", async () => {
    const fetchMock = mockUpstream({ ok: true });
    const batch = Array.from({ length: 20 }, (_, i) => call(i, "getTransaction", { hash: String(i) }));

    for (let i = 0; i < 3; i++) {
      expect((await POST(makeBatch(batch, "198.18.0.7"))).status).toBe(200);
    }
    const blocked = await POST(makeBatch(batch, "198.18.0.7"));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(60);
  });
});
