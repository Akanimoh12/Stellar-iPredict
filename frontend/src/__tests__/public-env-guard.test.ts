// @vitest-environment node
//
// Keypair generation needs a real Uint8Array prototype chain, which jsdom's
// buffer polyfill breaks (see fee-bump-route.test.ts); the guard has no DOM
// dependency, so run it in plain Node.
import { describe, it, expect } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  assertNoPublicSecrets,
  findExposedSecrets,
} from "@/config/public-env-guard.mjs";

describe("public env secret guard (issue #806)", () => {
  it("accepts the normal public configuration", () => {
    const env = {
      NEXT_PUBLIC_NETWORK: "testnet",
      NEXT_PUBLIC_ADMIN_PUBLIC_KEY: Keypair.random().publicKey(),
      NEXT_PUBLIC_MARKET_CONTRACT_ID: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      SPONSOR_SECRET_KEY: Keypair.random().secret(), // server-side: allowed
    };
    expect(findExposedSecrets(env)).toEqual([]);
    expect(() => assertNoPublicSecrets(env)).not.toThrow();
  });

  it("rejects NEXT_PUBLIC_SPONSOR_SECRET_KEY and points to the server variable", () => {
    const problems = findExposedSecrets({
      NEXT_PUBLIC_SPONSOR_SECRET_KEY: Keypair.random().secret(),
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("SPONSOR_SECRET_KEY");
    expect(problems[0]).toContain("/api/fee-bump");
  });

  it("ignores a declared but empty sponsor variable", () => {
    expect(findExposedSecrets({ NEXT_PUBLIC_SPONSOR_SECRET_KEY: "  " })).toEqual([]);
    expect(findExposedSecrets({ NEXT_PUBLIC_SPONSOR_SECRET_KEY: undefined })).toEqual([]);
  });

  it("rejects public variables named like secrets", () => {
    const problems = findExposedSecrets({
      NEXT_PUBLIC_API_SECRET: "x",
      NEXT_PUBLIC_DEPLOYER_PRIVATE_KEY: "y",
    });
    expect(problems).toHaveLength(2);
  });

  it("rejects a Stellar secret seed in any public variable", () => {
    const problems = findExposedSecrets({
      NEXT_PUBLIC_FEE_PAYER: Keypair.random().secret(),
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Stellar secret seed");
  });

  it("throws with every problem listed", () => {
    expect(() =>
      assertNoPublicSecrets({
        NEXT_PUBLIC_SPONSOR_SECRET_KEY: Keypair.random().secret(),
        NEXT_PUBLIC_FEE_PAYER: Keypair.random().secret(),
      }),
    ).toThrow(/NEXT_PUBLIC_SPONSOR_SECRET_KEY[\s\S]*NEXT_PUBLIC_FEE_PAYER/);
  });
});
