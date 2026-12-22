import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import config from "../../../tailwind.config";

const AA_BODY = 4.5;
const css = readFileSync(resolve(__dirname, "../../app/globals.css"), "utf8");

function luminance([r, g, b]: number[]): number {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return (
    0.2126 * lin(r / 255) + 0.7152 * lin(g / 255) + 0.0722 * lin(b / 255)
  );
}

function contrast(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function cssBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
}

function variables(block: string): Map<string, number[]> {
  const result = new Map<string, number[]>();
  for (const match of block.matchAll(/--([\w-]+):\s*([0-9 ]+);/g)) {
    result.set(`--${match[1]}`, match[2].trim().split(/\s+/).map(Number));
  }
  return result;
}

const themes = {
  dark: variables(cssBlock(":root")),
  light: variables(cssBlock('[data-theme="light"]')),
};

const colors = (config.theme?.extend?.colors ?? {}) as Record<
  string,
  Record<string, string>
>;
const accents = colors.accent;
const surfaces = colors.surface;
const accentTextNames = ["green", "red", "yellow"] as const;
const surfaceNames = ["DEFAULT", "card", "hover"] as const;

describe.each(Object.entries(themes))("accent contrast in %s theme", (_, tokens) => {
  for (const accent of accentTextNames) {
    for (const surface of surfaceNames) {
      it(`accent ${accent} meets AA on surface ${surface}`, () => {
        const accentToken = `--color-accent-${accent}`;
        const surfaceToken = `--color-surface-${surface === "DEFAULT" ? "" : surface.toLowerCase()}`;
        expect(accents[accent]).toContain(accentToken);
        expect(surfaces[surface]).toContain(
          surface === "DEFAULT" ? "--color-surface)" : surfaceToken
        );

        const foreground = tokens.get(accentToken);
        const background = tokens.get(
          surface === "DEFAULT" ? "--color-surface" : surfaceToken
        );
        expect(foreground).toBeDefined();
        expect(background).toBeDefined();
        const ratio = contrast(foreground!, background!);
        expect(ratio, `${accent} on ${surface} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(AA_BODY);
      });
    }
  }
});
