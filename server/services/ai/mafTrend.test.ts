import { describe, expect, it } from "vitest";

import type { MafTestResult, MafWorkoutAnalysis } from "../../storage/mafTests";
import { summarizeMafTrend } from "./mafTrend";

const TODAY = "2026-06-01";

function test(createdAt: string): MafTestResult {
  return { createdAt: new Date(createdAt) } as MafTestResult;
}

function analysis(createdAt: string, compliancePct: number, classification: string): MafWorkoutAnalysis {
  return { createdAt: new Date(createdAt), compliancePct, classification } as MafWorkoutAnalysis;
}

describe("summarizeMafTrend", () => {
  it("reports an empty trend when nothing is logged", () => {
    expect(summarizeMafTrend([], [], TODAY)).toEqual({
      testCount: 0,
      lastTestDaysAgo: null,
      latestClassification: null,
      latestCompliancePct: null,
      complianceTrend: "insufficient_data",
    });
  });

  it("counts tests and computes days since the most recent test", () => {
    const result = summarizeMafTrend(
      [test("2026-05-01T00:00:00Z"), test("2026-05-22T00:00:00Z"), test("2026-05-10T00:00:00Z")],
      [],
      TODAY,
    );
    expect(result.testCount).toBe(3);
    expect(result.lastTestDaysAgo).toBe(10); // newest is 2026-05-22, 10 days before TODAY
  });

  it("needs at least two scored analyses to call a direction", () => {
    const result = summarizeMafTrend(
      [test("2026-05-22T00:00:00Z")],
      [analysis("2026-05-22T00:00:00Z", 82, "mostly_compliant")],
      TODAY,
    );
    expect(result.latestCompliancePct).toBe(82);
    expect(result.latestClassification).toBe("mostly_compliant");
    expect(result.complianceTrend).toBe("insufficient_data");
  });

  it("flags an improving trend when compliance rises over time", () => {
    const result = summarizeMafTrend(
      [],
      [
        analysis("2026-03-01T00:00:00Z", 70, "over_ceiling"),
        analysis("2026-04-01T00:00:00Z", 85, "mostly_compliant"),
        analysis("2026-05-01T00:00:00Z", 95, "compliant"),
      ],
      TODAY,
    );
    expect(result.complianceTrend).toBe("improving");
    expect(result.latestClassification).toBe("compliant");
    expect(result.latestCompliancePct).toBe(95);
  });

  it("flags a declining trend when compliance falls over time", () => {
    const result = summarizeMafTrend(
      [],
      [
        analysis("2026-03-01T00:00:00Z", 95, "compliant"),
        analysis("2026-05-01T00:00:00Z", 75, "over_ceiling"),
      ],
      TODAY,
    );
    expect(result.complianceTrend).toBe("declining");
  });

  it("treats small movement within the threshold as flat", () => {
    const result = summarizeMafTrend(
      [],
      [
        analysis("2026-03-01T00:00:00Z", 88, "mostly_compliant"),
        analysis("2026-05-01T00:00:00Z", 90, "mostly_compliant"),
      ],
      TODAY,
    );
    expect(result.complianceTrend).toBe("flat");
  });

  it("keeps the same baseline as more tests are logged (audit M14)", () => {
    // The baseline used to be the oldest row in a 20-row fetch, so it slid
    // forward with every new test: an athlete who improved sharply and then held
    // steady watched "improving" decay to "flat" with no change in training.
    const early = analysis("2026-02-01T00:00:00Z", 60, "over_ceiling");
    const later = analysis("2026-05-01T00:00:00Z", 90, "compliant");

    const withTwo = summarizeMafTrend([], [early, later], TODAY);
    // Twenty more recent, steady analyses — enough to have pushed `early` out of
    // any row-capped window.
    const filler = Array.from({ length: 20 }, (_, i) =>
      analysis(`2026-05-${String(2 + i).padStart(2, "0")}T00:00:00Z`, 90, "compliant"),
    );
    const withMany = summarizeMafTrend([], [early, later, ...filler], TODAY);

    expect(withTwo.complianceTrend).toBe("improving");
    expect(withMany.complianceTrend).toBe("improving");
  });

  it("drops a baseline that has aged out of the window", () => {
    // Anchored to time: a reading from before the window is not the baseline,
    // however few rows there are.
    const result = summarizeMafTrend(
      [],
      [
        analysis("2025-06-01T00:00:00Z", 40, "over_ceiling"), // ~1 year before TODAY
        analysis("2026-05-01T00:00:00Z", 90, "compliant"),
      ],
      TODAY,
    );

    expect(result.complianceTrend).toBe("insufficient_data");
    expect(result.latestCompliancePct).toBe(90);
  });

  it("reports the athlete's real test count, not the fetched page size", () => {
    // `tests` is a bounded fetch, so counting it told anyone with more than
    // twenty logged tests that they had exactly twenty.
    const page = Array.from({ length: 20 }, (_, i) =>
      test(`2026-05-${String(1 + i).padStart(2, "0")}T00:00:00Z`),
    );

    expect(summarizeMafTrend(page, [], TODAY).testCount).toBe(20);
    expect(summarizeMafTrend(page, [], TODAY, { totalTestCount: 63 }).testCount).toBe(63);
  });

  it("orders by createdAt regardless of input order and ignores unscored analyses", () => {
    const result = summarizeMafTrend(
      [],
      [
        analysis("2026-05-01T00:00:00Z", 95, "compliant"),
        analysis("2026-03-01T00:00:00Z", 70, "over_ceiling"),
        { createdAt: new Date("2026-06-01T00:00:00Z"), compliancePct: null } as MafWorkoutAnalysis,
      ],
      TODAY,
    );
    // Latest *scored* is the 2026-05-01 row (the null-pct row is dropped).
    expect(result.latestCompliancePct).toBe(95);
    expect(result.complianceTrend).toBe("improving");
  });

  it("goes by when each test was run, not by when it was tagged", () => {
    // This week's test was tagged the day it was run; last month's older one
    // was tagged after it, today.
    const tagged = (id: string, at: string) =>
      ({ ...test(at), conditions: { workoutLogId: id } }) as unknown as MafTestResult;
    const scored = (id: string, at: string, pct: number, classification: string) => ({
      ...analysis(at, pct, classification),
      workoutLogId: id,
    });
    const newest = "2026-05-30T07:00:00Z";
    const today = "2026-06-01T07:00:00Z";

    const result = summarizeMafTrend(
      [tagged("may-30", newest), tagged("april-20", today)],
      [scored("may-30", newest, 95, "compliant"), scored("april-20", today, 70, "over_ceiling")],
      TODAY,
      { workoutDates: { "may-30": "2026-05-30", "april-20": "2026-04-20" } },
    );

    expect(result).toMatchObject({
      lastTestDaysAgo: 2,
      latestCompliancePct: 95,
      latestClassification: "compliant",
      complianceTrend: "improving",
    });
  });

  it("takes the one tagged last as the latest of two runs on one day", () => {
    const scored = (id: string, at: string, pct: number, classification: string) => ({
      ...analysis(at, pct, classification),
      workoutLogId: id,
    });
    const morning = scored("morning", "2026-05-30T08:00:00Z", 70, "over_ceiling");
    const evening = scored("evening", "2026-05-30T19:00:00Z", 95, "compliant");
    const workoutDates = { morning: "2026-05-30", evening: "2026-05-30" };

    for (const analyses of [
      [morning, evening],
      [evening, morning],
    ]) {
      expect(summarizeMafTrend([], analyses, TODAY, { workoutDates })).toMatchObject({
        latestCompliancePct: 95,
        latestClassification: "compliant",
        complianceTrend: "improving",
      });
    }
  });
});
