import { describe, expect, it, vi, afterEach } from "vitest";
import { buildServer } from "../server.js";
import { parseCorsOrigins } from "./cors.js";
import { createFakePool } from "../test/fakePool.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("wildcard CORS startup validation (#877)", () => {
  it("rejects a wildcard origin when credentials are enabled in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() =>
      buildServer({
        corsOrigins: ["*"],
        corsCredentials: true,
        pool: createFakePool(),
        logger: false,
      }),
    ).toThrow(/wildcard origin '\*' cannot be combined with credentials: true/i);
  });

  it("rejects wildcard subdomain patterns with credentials", () => {
    expect(() => parseCorsOrigins("https://*.example.com", { credentials: true }))
      .toThrow(/wildcard origin/);
  });

  it("continues to reject wildcard origins even when credentials are disabled", () => {
    expect(() => parseCorsOrigins("*", { credentials: false })).toThrow(/wildcard origin/);
  });
});
