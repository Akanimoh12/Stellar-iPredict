// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

async function loadHeaders(): Promise<Record<string, string>> {
  vi.resetModules();
  const { default: config } = await import("../../next.config.mjs");
  const rules = await config.headers();
  const rule = rules.find((r: { source: string }) => r.source === "/(.*)");
  return Object.fromEntries(
    rule.headers.map((h: { key: string; value: string }) => [h.key, h.value])
  );
}

function resetSecurityEnv() {
  vi.stubEnv("NEXT_PUBLIC_NETWORK", "");
  vi.stubEnv("NEXT_PUBLIC_SOROBAN_RPC_URL", "");
  vi.stubEnv("NEXT_PUBLIC_HORIZON_URL", "");
  vi.stubEnv("NEXT_PUBLIC_FRIENDBOT_URL", "");
  vi.stubEnv("NEXT_PUBLIC_API_URL", "");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("security headers", () => {
  it("sets a restrictive CSP with mainnet defaults in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    resetSecurityEnv();

    const headers = await loadHeaders();

    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Permissions-Policy"]).toContain("camera=()");

    const csp = headers["Content-Security-Policy"];
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("img-src 'self' data: blob: https:");
    expect(csp).toContain("font-src 'self' data:");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("https://mainnet.sorobanrpc.com");
    expect(csp).toContain("https://horizon.stellar.org");
    expect(csp).not.toContain("friendbot.stellar.org");
    expect(csp).not.toContain("ws:");
  });

  it("adds configured and testnet origins to connect-src", async () => {
    vi.stubEnv("NODE_ENV", "production");
    resetSecurityEnv();
    vi.stubEnv("NEXT_PUBLIC_NETWORK", "testnet");
    vi.stubEnv("NEXT_PUBLIC_SOROBAN_RPC_URL", "https://rpc.example.com/v1");
    vi.stubEnv("NEXT_PUBLIC_HORIZON_URL", "https://horizon.example.com");
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com/");

    const csp = (await loadHeaders())["Content-Security-Policy"];

    expect(csp).toContain("https://rpc.example.com");
    expect(csp).not.toContain("https://rpc.example.com/v1");
    expect(csp).toContain("https://horizon.example.com");
    expect(csp).toContain("https://friendbot.stellar.org");
    expect(csp).toContain("https://api.example.com");
  });

  it("allows eval and websockets only in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    resetSecurityEnv();

    const csp = (await loadHeaders())["Content-Security-Policy"];

    expect(csp).toContain("'unsafe-eval'");
    expect(csp).toContain("ws:");
  });
});
