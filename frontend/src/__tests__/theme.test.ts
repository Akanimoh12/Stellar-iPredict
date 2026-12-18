// @vitest-environment node
import { readFileSync } from "fs";
import { resolve } from "path";
import { describe, expect, it } from "vitest";

describe("theme initialization", () => {
  const layout = readFileSync(resolve(__dirname, "../app/layout.tsx"), "utf8");
  const hook = readFileSync(resolve(__dirname, "../hooks/useTheme.ts"), "utf8");
  const css = readFileSync(resolve(__dirname, "../app/globals.css"), "utf8");

  it("uses the same storage key in the startup script and hook", () => {
    expect(layout).toContain('localStorage.getItem("ipredict-theme")');
    expect(hook).toContain('const STORAGE_KEY = "ipredict-theme"');
  });

  it("honors the system preference before hydration", () => {
    expect(layout).toContain('prefers-color-scheme: dark');
    expect(hook).toContain('prefers-color-scheme: dark');
    expect(layout).toContain('document.documentElement.dataset.theme');
  });

  it("defines semantic light theme tokens", () => {
    expect(css).toContain('[data-theme="light"]');
    expect(css).toContain("--color-surface-card: 255 255 255;");
    expect(css).toContain("--color-text-primary: 15 23 42;");
  });
});
