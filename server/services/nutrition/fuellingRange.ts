import {
  effectiveTargetWindowed,
  type PeriodizationConfig,
  singleDayWindow,
  type TrainingLoadWindow,
} from "@shared/nutritionTargets";
import type { BlockViewPoint, EffectiveTargetSummary, FuellingDayPoint, NutritionTarget } from "@shared/schema";

import { type DailyUtss, eachDate, toUtssByDate } from "./blockView";
import { groupByLogDate, type LogEntryWithFood, roundMacros, sumNutrition } from "./rollup";

/**
 * Build a resolver for "the target version effective on `date`" — the latest
 * one whose effectiveFrom is on or before that day. Mirrors
 * storage.getCurrentTarget's rule, but in memory, so a whole range resolves
 * from a single history read.
 *
 * Both call sites below visit dates in ascending order (block-view points and
 * the `eachDate` range are both ascending), so the applicable target only
 * ever moves forward. Walking a single pointer through targets sorted
 * oldest-first — instead of rescanning the full history from the top for
 * every date — drops resolution from O(days × targets) to O(days + targets).
 * `createTarget` keeps exactly one row per (user, effectiveFrom), so
 * effectiveFrom is a strict total order here — no tie-break to preserve.
 */
function makeBaselineResolver(targets: NutritionTarget[]): (date: string) => NutritionTarget | null {
  const sortedOldestFirst = [...targets].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1));
  let idx = 0;
  let current: NutritionTarget | null = null;
  return (date: string) => {
    while (idx < sortedOldestFirst.length && sortedOldestFirst[idx].effectiveFrom <= date) {
      current = sortedOldestFirst[idx];
      idx++;
    }
    return current;
  };
}

/** Map a stored target row's periodisation columns to the calculator's config. */
export function periodizationConfigFromTarget(t: NutritionTarget): PeriodizationConfig {
  return {
    enabled: t.periodizationEnabled,
    referenceUtss: t.referenceUtss ?? 0,
    carbGramsPerUtss: t.carbGramsPerUtss ?? 0,
    recoveryEnabled: t.recoveryEnabled ?? false,
    recoveryProteinBumpFrac: t.recoveryProteinBumpFrac ?? undefined,
    preloadCarbGramsPerUtss: t.preloadCarbGramsPerUtss ?? undefined,
    preloadDaysAhead: t.preloadDaysAhead ?? undefined,
    phaseAware: t.phaseAware ?? false,
    maxCarbDeltaG: t.maxCarbDeltaG ?? undefined,
  };
}

/**
 * How much training context a baseline's effective target reads: none for a
 * flat target, the day's own load for load-only periodisation, and the full
 * window (recent load, upcoming plan, phase) once an adaptive knob is on. The
 * daily summary and the fuelling range both decide by this and build the
 * window the same way (fetchTrainingLoadWindows), so a day's target is the same
 * on the Nutrition page and on its Timeline chip; the range used to give every
 * day the single-day window. C31 (CODEBASE_ANALYSIS_2026-10-03)
 */
export type TargetLoadNeed = "none" | "day" | "window";

export function targetLoadNeed(target: NutritionTarget): TargetLoadNeed {
  if (!target.periodizationEnabled) return "none";
  return (target.recoveryEnabled ?? false) || targetReadsFuture(target) ? "window" : "day";
}

/** Whether the target's window must carry the upcoming plan (pre-load, phase). */
export function targetReadsFuture(target: NutritionTarget): boolean {
  return (target.preloadCarbGramsPerUtss ?? 0) > 0 || (target.phaseAware ?? false);
}

/**
 * The window a day's effective target is built from, given its baseline, the
 * day's own load and, for an adaptive target, the day's full window (fetched
 * with the upcoming plan when any day in the batch reads it, so it is dropped
 * here for a target that does not).
 */
function targetWindowFor(
  baseline: NutritionTarget,
  dayLoad: DailyUtss | undefined,
  fullWindow: TrainingLoadWindow | undefined,
): TrainingLoadWindow {
  const need = targetLoadNeed(baseline);
  if (need === "none") return singleDayWindow(0);
  if (need === "day" || !fullWindow) {
    return singleDayWindow(dayLoad?.utss ?? 0, dayLoad?.plannedUtss);
  }
  if (targetReadsFuture(baseline)) return fullWindow;
  return { ...fullWindow, upcoming: [], phase: null, daysUntilRace: null };
}

/** What a fuelling range has to fetch for its days' targets (see targetLoadNeed). */
export interface RangeLoadNeeds {
  /** Some day's target reads only that day's UTSS. */
  dayUtss: boolean;
  /** The days whose target reads a full window, ascending. */
  windowDates: string[];
  /** Some of those windows read the upcoming plan. */
  includeFuture: boolean;
}

export function rangeLoadNeeds(
  targets: NutritionTarget[],
  range: { from: string; to: string },
): RangeLoadNeeds {
  const resolveBaseline = makeBaselineResolver(targets);
  const needs: RangeLoadNeeds = { dayUtss: false, windowDates: [], includeFuture: false };
  for (const date of eachDate(range.from, range.to)) {
    const baseline = resolveBaseline(date);
    const need = baseline ? targetLoadNeed(baseline) : "none";
    if (need === "day") needs.dayUtss = true;
    if (baseline && need === "window") {
      needs.windowDates.push(date);
      needs.includeFuture ||= targetReadsFuture(baseline);
    }
  }
  return needs;
}

/**
 * Build a day's EffectiveTargetSummary from its baseline target + a training-load
 * window, reusing the shared `effectiveTargetWindowed` calculator. Shared with the
 * daily-summary route's resolver so a day's target is derived identically
 * everywhere. The window carries today's load plus, for an adaptive target,
 * recent actual load and upcoming planned load (the daily summary and the
 * fuelling range); the block view passes a `singleDayWindow` so it stays a
 * load-correlation view. Pure; carbs/calories/protein flex only when
 * periodisation (and the matching knob) is on.
 */
export function buildEffectiveTargetSummary(
  baseline: NutritionTarget,
  window: TrainingLoadWindow,
): EffectiveTargetSummary {
  const result = effectiveTargetWindowed(
    {
      calories: baseline.calories,
      proteinG: baseline.proteinG,
      carbG: baseline.carbG,
      fatG: baseline.fatG,
    },
    window,
    periodizationConfigFromTarget(baseline),
  );
  return {
    calories: result.calories,
    proteinG: result.proteinG,
    carbG: result.carbG,
    fatG: result.fatG,
    carbDeltaG: result.carbDeltaG,
    baseLoadDeltaG: result.baseLoadDeltaG,
    recoveryDeltaG: result.recoveryDeltaG,
    preloadDeltaG: result.preloadDeltaG,
    proteinDeltaG: result.proteinDeltaG,
    utss: baseline.periodizationEnabled ? Math.round(window.dayUtss * 10) / 10 : 0,
    scaled: result.scaled,
    reasonCodes: result.reasonCodes,
    explanation: result.explanation,
    phase: window.phase,
  };
}

/** Minimal per-workout outcome slice for the correlation decoration. */
export interface DayOutcomeWorkout {
  date: string;
  rpe: number | null;
  compliancePct: number | null;
}

function meanOfProperty<T>(
  items: T[],
  selector: (item: T) => number | null | undefined,
  round: (n: number) => number,
): number | null {
  let sum = 0;
  let count = 0;
  for (const item of items) {
    const val = selector(item);
    if (val != null) {
      sum += val;
      count++;
    }
  }
  return count > 0 ? round(sum / count) : null;
}

/**
 * Roadmap G — decorate block-view points with the day's outcome fields for the
 * fuelling↔performance correlation: the load-scaled carb target (the baseline
 * scaled by the day's RAW UTSS — the point's own utss is display-rounded — and
 * deliberately not the adaptive recovery/pre-load window the daily summary and
 * fuelling range add, so this stays a load-correlation view) and the day's
 * mean session RPE / prescription compliance from its workout logs. Pure;
 * fields are null on days with no target or no recorded outcome.
 */
export function decorateBlockPointsWithOutcomes(
  points: BlockViewPoint[],
  workoutLogs: readonly DayOutcomeWorkout[],
  targets: NutritionTarget[],
  dailyLoads: ReadonlyArray<DailyUtss>,
): BlockViewPoint[] {
  const resolveBaseline = makeBaselineResolver(targets);
  const utssByDate = toUtssByDate(dailyLoads);
  const logsByDate = new Map<string, DayOutcomeWorkout[]>();
  for (const log of workoutLogs) {
    const list = logsByDate.get(log.date) ?? [];
    list.push(log);
    logsByDate.set(log.date, list);
  }

  return points.map((point) => {
    const baseline = resolveBaseline(point.date);
    const dayLogs = logsByDate.get(point.date) ?? [];
    return {
      ...point,
      carbTargetG: baseline
        ? buildEffectiveTargetSummary(baseline, singleDayWindow(utssByDate.get(point.date) ?? 0)).carbG
        : null,
      avgRpe: meanOfProperty(dayLogs, (l) => l.rpe, (n) => Math.round(n * 10) / 10),
      compliancePct: meanOfProperty(dayLogs, (l) => l.compliancePct, Math.round),
    };
  });
}

/**
 * Phase 2 (Timeline integration) — per-day fuelling progress for the home-screen
 * chips: each day's intake totals, its effective target (resolved exactly as
 * the daily summary resolves it: `dailyLoads` for a load-only target, `windows`
 * from fetchTrainingLoadWindows for an adaptive one — see rangeLoadNeeds), and
 * whether a post-workout meal was logged. Every day in `[from, to]` gets a
 * point (zero totals / null target where there's no data). Pure and DB-free so
 * the windowing + target-resolution rules are unit-testable.
 */
export function buildFuellingRange(
  rows: LogEntryWithFood[],
  dailyLoads: ReadonlyArray<DailyUtss>,
  targets: NutritionTarget[],
  range: { from: string; to: string },
  windows: ReadonlyMap<string, TrainingLoadWindow> = new Map(),
): FuellingDayPoint[] {
  const rowsByDate = groupByLogDate(rows);
  const loadByDate = new Map(dailyLoads.map((day) => [day.date, day]));
  const resolveBaseline = makeBaselineResolver(targets);

  const points: FuellingDayPoint[] = [];
  for (const date of eachDate(range.from, range.to)) {
    const dayRows = rowsByDate.get(date) ?? [];
    const baseline = resolveBaseline(date);
    points.push({
      date,
      totals: roundMacros(sumNutrition(dayRows)),
      effectiveTarget: baseline
        ? buildEffectiveTargetSummary(
            baseline,
            targetWindowFor(baseline, loadByDate.get(date), windows.get(date)),
          )
        : null,
      hasPostWorkoutFuel: dayRows.some((r) => r.mealType === "post_workout"),
    });
  }
  return points;
}
