import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "@/utils/logger";

const ADDRESS = "G" + "A".repeat(51) + "WXYZ";
const SECRET = "S" + "B".repeat(55);
const XDR = "AAAAAgAAAAB+/".repeat(12) + "==";
const HASH = "ab".repeat(32);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("createLogger", () => {
  it("writes to the matching console method with scope and context", () => {
    const log = createLogger("soroban");
    for (const level of ["debug", "info", "warn", "error"] as const) {
      const spy = vi.spyOn(console, level).mockImplementation(() => {});
      log[level]("hello", { hash: HASH });
      expect(spy).toHaveBeenCalledExactlyOnceWith("[iPredict][soroban] hello", { hash: HASH });
    }
  });

  it("silences debug and info in production but keeps warn and error", () => {
    vi.stubEnv("NODE_ENV", "production");
    const log = createLogger("test");
    const calls = (["debug", "info", "warn", "error"] as const).map((level) => {
      const spy = vi.spyOn(console, level).mockImplementation(() => {});
      log[level]("x");
      return spy.mock.calls.length;
    });
    expect(calls).toEqual([0, 0, 1, 1]);
  });

  it("redacts XDR, secret keys and addresses wherever they appear", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    createLogger("test").error(`failed for bet_1_${ADDRESS}`, {
      signedXdr: "short",
      nested: [{ text: `tx ${XDR} key ${SECRET}` }],
      err: new Error(`account ${ADDRESS} not found`),
    });

    const [line, context] = spy.mock.calls[0];
    expect(line).toBe("[iPredict][test] failed for bet_1_GAAA...WXYZ");
    expect(context).toMatchObject({
      signedXdr: "[redacted xdr]",
      nested: [{ text: "tx [redacted xdr] key [redacted key]" }],
      err: { name: "Error", message: "account GAAA...WXYZ not found" },
    });
    expect(JSON.stringify(context)).not.toContain(ADDRESS);
  });

  it("does not throw on circular context", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    createLogger("test").warn("loop", loop);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
