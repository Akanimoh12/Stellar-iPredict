import { describe, it, expect } from "vitest";
import { xlmToStroops, stroopsToXlm } from "@/utils/stroops";

describe("xlmToStroops", () => {
  it("converts a whole XLM amount", () => {
    expect(xlmToStroops("100")).toBe(1_000_000_000n);
  });

  it("converts a simple fractional amount", () => {
    expect(xlmToStroops("19.99")).toBe(199_900_000n);
  });

  it("converts an amount with the full 7 decimals", () => {
    expect(xlmToStroops("1.2345678")).toBe(12_345_678n);
  });

  it("pads a short fractional part", () => {
    expect(xlmToStroops("1.5")).toBe(15_000_000n);
  });

  it("rounds half-up past the 7th decimal", () => {
    expect(xlmToStroops("1.00000005")).toBe(10_000_001n);
    expect(xlmToStroops("1.00000004")).toBe(10_000_000n);
  });

  it("stays exact for large amounts that lose precision through float math", () => {
    // 935732475.8236611 * 1e7, done as a float then rounded, used to land one
    // stroop short of the true value — this must come out exact.
    expect(xlmToStroops("935732475.8236611")).toBe(9_357_324_758_236_611n);
  });

  it("accepts a number input, matching its own decimal rendering", () => {
    expect(xlmToStroops(19.99)).toBe(199_900_000n);
  });

  it("rejects a non-decimal string", () => {
    expect(() => xlmToStroops("abc")).toThrow(RangeError);
  });

  it("rejects exponent notation", () => {
    expect(() => xlmToStroops("1e3")).toThrow(RangeError);
  });

  it("round-trips through stroopsToXlm", () => {
    const stroops = xlmToStroops("42.5");
    expect(stroopsToXlm(stroops)).toBe(42.5);
  });
});
