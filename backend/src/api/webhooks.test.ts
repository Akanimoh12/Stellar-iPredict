import { describe, expect, it } from "vitest";
import { verifyWebhookSignature, webhookSignature } from "./webhooks.js";

describe("webhook signatures", () => {
  it("creates a verifiable HMAC SHA-256 signature", () => {
    const payload = JSON.stringify({ event: "market.resolved", marketId: 42 });
    const signature = webhookSignature(payload, "shared-secret");

    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(payload, "shared-secret", signature)).toBe(true);
    expect(verifyWebhookSignature(payload, "wrong-secret", signature)).toBe(false);
  });
});
