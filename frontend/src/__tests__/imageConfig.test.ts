// @vitest-environment node
import { describe, expect, it } from "vitest";
import allowedImageHosts from "@/config/imageHosts.json";
import config from "../../next.config.mjs";

describe("Next image remote patterns", () => {
  it("matches the shared image host allowlist", () => {
    const patterns = config.images.remotePatterns as Array<Record<string, string>>;

    expect(patterns.map((pattern) => pattern.hostname)).toEqual(allowedImageHosts);
    for (const pattern of patterns) {
      expect(pattern.protocol).toBe("https");
      expect(pattern.port).toBe("");
      expect(pattern.pathname).toBe("/**");
    }
  });
});
