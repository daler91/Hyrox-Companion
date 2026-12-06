import { describe, expect, it } from "vitest";

import { buildRecalculationSummary, getStyleLabel } from "../trainingStyleModel";

describe("getStyleLabel", () => {
  it("names the known training styles", () => {
    expect(getStyleLabel("balanced_default")).toBe("Balanced");
    expect(getStyleLabel("maf_method")).toBe("MAF Method");
  });

  // An audit entry can carry a style id this build does not know (a retired
  // style, or one added server-side first); it reads as the default style.
  it("falls back to Balanced for an unknown or empty style id", () => {
    expect(getStyleLabel("polarized_80_20")).toBe("Balanced");
    expect(getStyleLabel("")).toBe("Balanced");
  });
});

describe("buildRecalculationSummary", () => {
  it("adds the MAF ceiling recompute only for the MAF method", () => {
    const maf = buildRecalculationSummary("maf_method");
    const balanced = buildRecalculationSummary("balanced_default");

    expect(maf).toEqual([...balanced, expect.stringMatching(/MAF heart-rate ceiling/)]);
    expect(balanced.some((line) => /MAF/.test(line))).toBe(false);
  });

  it("returns a fresh list each call so a caller can extend it safely", () => {
    const first = buildRecalculationSummary("balanced_default");
    first.push("mutated");
    expect(buildRecalculationSummary("balanced_default")).not.toContain("mutated");
  });
});
