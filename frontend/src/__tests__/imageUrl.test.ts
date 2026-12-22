import { describe, expect, it } from "vitest";
import { getAllowedImageHosts, isAllowedImageUrl } from "@/utils/imageUrl";

describe("isAllowedImageUrl", () => {
  it("allows HTTPS URLs on every configured host", () => {
    for (const host of getAllowedImageHosts()) {
      expect(isAllowedImageUrl(`https://${host}/image.png?w=640`)).toBe(true);
    }
  });

  it("matches hostnames case-insensitively", () => {
    expect(isAllowedImageUrl("https://IMAGES.UNSPLASH.COM/a.png")).toBe(true);
  });

  it("allows local root-relative paths", () => {
    expect(isAllowedImageUrl("/market-images/example.png")).toBe(true);
  });

  it.each([
    "http://images.unsplash.com/a.png",
    "https://evil.example.com/a.png",
    "https://images.unsplash.com.evil.example.com/a.png",
    "https://user@images.unsplash.com/a.png",
    "https://images.unsplash.com:8443/a.png",
    "//images.unsplash.com/a.png",
    "https://images.unsplash.com\\@evil.example.com/a.png",
    "javascript:alert(1)",
    "not a url",
    "",
  ])("rejects %s", (value) => {
    expect(isAllowedImageUrl(value)).toBe(false);
  });
});
