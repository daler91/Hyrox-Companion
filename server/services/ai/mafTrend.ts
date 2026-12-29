import { addDaysToISODate, dayDiff, toIsoDateUtc } from "@shared/dateUtils";

import type { MafTrendSummary } from "../../gemini/types";
import type { MafTestResult, MafWorkoutAnalysis } from "../../storage/mafTests";
import { mafTestWorkoutLogId } from "../mafWorkoutDates";

// Compliance is "how well the test held the MAF ceiling" (higher = better), so
// a rising percentage over time is an improving trend. Require a few points of
// movement before calling a direction so noise between tests reads as "flat".
const COMPLIANCE_TREND_THRESHOLD_PCT = 5;

/**
 * How far back the compliance trend looks for its baseline.
 *
 * The baseline used to be "the oldest analysis in whatever rows were fetched",
 * and the fetch defaulted to the newest 20 — so the reference point slid forward
 * every time the athlete logged another test. Someone who improved sharply and
 * then held steady watched "improving" decay to "flat" with no change in their
 * training, purely because the early tests fell out of the window (audit M14).
 *
 * A trend has to be anchored to TIME, not to a row count. Six months is the
 * policy choice: MAF tests are typically repeated every four to six weeks, so a
 * 90-day window would yield only two or three points to trend across — thin for
 * a comparison that already needs 5 percentage points of movement before it
 * calls a direction. Half a year gives four to six and is still recognisably
 * "recent". Comparing against the athlete's all-time first test would be equally
 * stable, but would keep crediting a beginner's first month years later.
 */
const COMPLIANCE_BASELINE_DAYS = 180;

/** An analysis the trend can place: scored, with the day it stands for. */
interface ScoredAnalysis {
  readonly day: string;
  readonly taggedAt: number;
  readonly compliancePct: number;
  readonly classification: string | null;
}

/** Oldest first; two on one day keep the order they were tagged in. */
function byDay(a: ScoredAnalysis, b: ScoredAnalysis): number {
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  return a.taggedAt - b.taggedAt;
}

/**
 * Summarize an athlete's MAF test history into the compact trend the coaching
 * context carries. `tests` and `analyses` are the user's rows (any order); the
 * summary is cadence + compliance based — see {@link MafTrendSummary}.
 *
 * A test counts on the day its workout was run (`opts.workoutDates`), as the
 * MAF charts date it. The rows' own `createdAt` is when the run was tagged: an
 * athlete who tagged last month's test after this week's was told their newest
 * result was the old one, that it had been 0 days since a test, and that
 * compliance was falling when it was rising. It only stands in for a workout
 * that is gone. `today` is the athlete's own calendar day.
 */
export function summarizeMafTrend(
  tests: MafTestResult[],
  analyses: MafWorkoutAnalysis[],
  today: string,
  opts: {
    /**
     * The athlete's true lifetime test count. `tests` is a bounded fetch, so
     * counting it reported "20 tests" to anyone who had logged more than twenty
     * (audit M14). Omitted, the array length is used, which keeps existing
     * callers unchanged.
     */
    readonly totalTestCount?: number;
    /** Each tagged workout's own date, by workout id (`getWorkoutDates`). */
    readonly workoutDates?: Readonly<Record<string, string>>;
  } = {},
): MafTrendSummary {
  const workoutDates = new Map(Object.entries(opts.workoutDates ?? {}));
  const dayOf = (workoutLogId: string | null, createdAt: Date | null): string | null =>
    workoutDates.get(workoutLogId ?? "") ?? (createdAt ? toIsoDateUtc(createdAt) : null);

  const lastTestDay = tests.reduce<string | null>((latest, test) => {
    const day = dayOf(mafTestWorkoutLogId(test), test.createdAt);
    return day !== null && (latest === null || day > latest) ? day : latest;
  }, null);
  const lastTestDaysAgo = lastTestDay === null ? null : Math.max(0, dayDiff(lastTestDay, today));

  // Oldest → newest, keeping only analyses we can score.
  const scored = analyses
    .flatMap((analysis): ScoredAnalysis[] => {
      const { compliancePct, classification, createdAt } = analysis;
      const day = dayOf(analysis.workoutLogId, createdAt);
      if (compliancePct == null || day === null) return [];
      return [{ day, taggedAt: createdAt?.getTime() ?? 0, compliancePct, classification }];
    })
    .sort(byDay);

  const latest = scored.at(-1) ?? null;
  const latestCompliancePct = latest?.compliancePct ?? null;
  const latestClassification =
    (latest?.classification as MafTrendSummary["latestClassification"]) ?? null;

  // Oldest analysis inside a fixed trailing window, not `scored[0]` — see
  // COMPLIANCE_BASELINE_DAYS for why the row-position baseline was wrong.
  const baselineCutoff = addDaysToISODate(today, -COMPLIANCE_BASELINE_DAYS);
  const inWindow = scored.filter((analysis) => analysis.day >= baselineCutoff);

  let complianceTrend: MafTrendSummary["complianceTrend"] = "insufficient_data";
  if (latest && inWindow.length >= 2) {
    const delta = latest.compliancePct - inWindow[0].compliancePct;
    if (delta > COMPLIANCE_TREND_THRESHOLD_PCT) complianceTrend = "improving";
    else if (delta < -COMPLIANCE_TREND_THRESHOLD_PCT) complianceTrend = "declining";
    else complianceTrend = "flat";
  }

  return {
    testCount: opts.totalTestCount ?? tests.length,
    lastTestDaysAgo,
    latestClassification,
    latestCompliancePct,
    complianceTrend,
  };
}
