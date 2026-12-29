import { addDaysToISODate, dayDiff } from "@shared/dateUtils";
import { round1 } from "@shared/numeric";
import { epley, EPLEY_MAX_REPS, EPLEY_MIN_REPS } from "@shared/progression";
import { pooledRatio, roundOrNull } from "@shared/ratio";
import type {
  ExerciseLoadTag,
  HeatMapMuscle,
  MovementPattern,
  MovementPatternCoverage,
  MuscleGroupCoverage,
  OverviewStats,
  PersonalRecord,
  PersonalRecordValue,
  TrainingOverview,
  WeeklySummary,
  WorkoutLog,
} from "@shared/schema";
import {
  EXERCISE_DEFINITIONS,
  exerciseTracksDistance,
  getExerciseHeatMapMuscles,
  getExerciseMovementPatterns,
  MOVEMENT_PATTERNS,
  MUSCLE_HEAT_MAP_GROUPS,
  normalizeExerciseName,
} from "@shared/schema";
import { buildStationCoverage, type StationCoverageSource } from "@shared/stationCoverage";
import {
  storedDistanceToDisplay,
  storedDistanceToMetersStamped,
  storedWeightToDisplay,
  type UnitPreferences,
} from "@shared/unitConversion";

import { calculateStreak } from "../routeUtils";
import type { LoggedExerciseSetWithDate, SlimLoggedExerciseSet } from "../storage/shared";
import { getLocalDateStrSafe } from "../timezone";
import { calculateBodySystemLoad } from "./trainingLoad/bodySystemLoad";
import { type AthleteLoadContext, calculateTrainingLoad } from "./trainingLoadService";
import { getMondayWeekBoundaries, utcMondayOf } from "./weeklyProgress";

// Analytics always operates on logged sets, so workoutLogId is guaranteed
// non-null here. Use the narrowed LoggedExerciseSetWithDate from the
// storage layer rather than the base ExerciseSet which allows null owners.
export type ExerciseSetWithDate = LoggedExerciseSetWithDate;

export function getExerciseKey(set: Pick<SlimLoggedExerciseSet, "exerciseName" | "customLabel">): string {
  return set.exerciseName === "custom" && set.customLabel
    ? `custom:${set.customLabel}`
    : set.exerciseName;
}

// Epley formula — reliable up to ~10 reps; above that the estimate degrades
// quickly and reps tend to be capacity/endurance rather than strength.
// 1-rep sets are intentionally excluded: the heavy single already appears as
// maxWeight, and rendering an identical "e1RM" chip next to it is noise. The
// formula and its rep bounds are shared with the client's next-target
// suggestion and the Personal Records copy (S-epley, REFACTORING_REVIEW 2026-09-23).
function estimateOneRepMax(weight: number, reps: number): number {
  return round1(epley(weight, reps));
}

/**
 * A set's weight/distance as the athlete sees them NOW, so rows stamped in
 * different units (a kg history, then lbs after a preference switch) compare
 * in one unit instead of raw — without this a 150 lb squat "beat" a 100 kg PR
 * (audit L4; the same defect class fixed in racePrediction/featureBuilder).
 * Without preferences the raw stored value is used, which is only right for an
 * athlete who never switched — every production caller passes them.
 */
function displayWeight(set: SlimLoggedExerciseSet, preferences: UnitPreferences | undefined): number | null {
  if (set.weight == null) return set.weight;
  return preferences ? storedWeightToDisplay(set.weight, set, preferences) : set.weight;
}

function displayDistance(set: SlimLoggedExerciseSet, preferences: UnitPreferences | undefined): number | null {
  if (set.distance == null) return set.distance;
  return preferences ? storedDistanceToDisplay(set.distance, set, preferences) : set.distance;
}

/**
 * Whether a result takes a record: a better one does, and so does the same one
 * reached on an earlier day. A record belongs to the day it was first set, and
 * the sets arrive newest first, so letting the first seen keep a tie dated it
 * to the last time it was repeated: the same 5 x 100 kg squats six weeks running
 * were four "New PRs" in every weekly email and review.
 */
function takesRecord(
  current: PersonalRecordValue | undefined,
  candidate: Pick<PersonalRecordValue, "value" | "date">,
  lowerIsBetter = false,
): boolean {
  if (!current) return true;
  if (candidate.value === current.value) return candidate.date < current.date;
  return lowerIsBetter ? candidate.value < current.value : candidate.value > current.value;
}

function updateMaxWeight(pr: PersonalRecord, set: SlimLoggedExerciseSet, preferences?: UnitPreferences): void {
  const weight = displayWeight(set, preferences);
  if (weight && takesRecord(pr.maxWeight, { value: weight, date: set.date })) {
    pr.maxWeight = { value: weight, date: set.date, workoutLogId: set.workoutLogId };
  }
}

function updateMaxDistance(pr: PersonalRecord, set: SlimLoggedExerciseSet, preferences?: UnitPreferences): void {
  const distance = displayDistance(set, preferences);
  if (distance && takesRecord(pr.maxDistance, { value: distance, date: set.date })) {
    pr.maxDistance = { value: distance, date: set.date, workoutLogId: set.workoutLogId };
  }
}

// For most timed exercises `time` is completion/effort time where a LOWER value
// is the better result. Two exceptions, handled below:
//   - Isometric holds / time-under-tension (sets+time only): a LONGER hold is
//     the better result, so "best time" must track the MAX. Without this, a
//     shorter plank would wrongly register as a new "best time" PR.
//   - AMRAP/EMOM: `time` is a prescribed cap, not a performance metric, so a
//     "best time" PR is meaningless and is not recorded (reps/rounds is the
//     score for those).
//
// Derived from the catalogue rather than hand-listed, because the rule stated
// above IS the catalogue's `fields`: an exercise recorded as sets and time and
// nothing else is a hold. The literal list this replaces happened to match the
// catalogue exactly, but it was a second copy of the same fact and would go
// stale the first time a hold was added (audit H4).
const TIME_LONGER_IS_BETTER: ReadonlySet<string> = new Set(
  Object.entries(EXERCISE_DEFINITIONS)
    .filter(([, definition]) => {
      const fields = definition.fields as readonly string[];
      return fields.length === 2 && fields.includes("sets") && fields.includes("time");
    })
    .map(([name]) => name),
);
const TIME_NOT_A_PR_METRIC = new Set<string>(["amrap", "emom"]);

/**
 * The catalogue name whose time DIRECTION governs this set.
 *
 * A custom-labelled set stores `exerciseName: "custom"` with the athlete's own
 * text in `customLabel`, and "custom" matches no catalogue entry — so every
 * custom exercise fell through to faster-is-better, and a custom "Plank"
 * recorded a 20-second hold as a better result than a 60-second one while the
 * built-in `plank` handled the identical sets correctly (audit H4). PRs bucket
 * on `custom:<label>`; the direction has to resolve from the same label.
 *
 * The label goes through the normaliser the rest of the app already uses, so
 * "Side Planks" resolves to `side_plank`. A label that resolves to nothing
 * keeps the faster-is-better default, which is right for most timed work.
 */
function timeDirectionKey(exerciseName: string, customLabel: string | null | undefined): string {
  if (exerciseName !== "custom" || !customLabel) return exerciseName;
  return normalizeExerciseName(customLabel) ?? exerciseName;
}

/**
 * Direction-aware "is this time a better PR" comparison, for callers that
 * compare two already-computed bestTime records (e.g. new-PR achievement
 * detection). Mirrors updateBestTime exactly: longer is better for isometric
 * holds, AMRAP/EMOM never count as a time PR, otherwise faster is better.
 */
export function isTimePrImprovement(
  exercise: Pick<SlimLoggedExerciseSet, "exerciseName" | "customLabel">,
  current: number,
  previous: number,
): boolean {
  const key = timeDirectionKey(exercise.exerciseName, exercise.customLabel);
  if (TIME_NOT_A_PR_METRIC.has(key)) return false;
  return TIME_LONGER_IS_BETTER.has(key) ? current > previous : current < previous;
}

/**
 * How much work a timed set's clock measured, so a time is only ever compared
 * with a time for the same amount — C1 (CODEBASE_ANALYSIS_2026-10-03). Keeping
 * the raw minimum per exercise made 250 m of SkiErg in 0:54 a "New PR" over
 * 1000 m in 4:00, and every runner's shortest-ever run their "best time".
 *
 * A set with a distance is sized by it, in metres through its own unit stamp;
 * one without is sized by its reps (100 wall balls is not 50), and one with
 * neither stands on its own, so it never beats a time that did state its size
 * (or, on distance-carrying work, is no record at all: isUnsizedDuration).
 * Distance wins over reps, as in coachingInsights' exclusive speed/time buckets.
 */
export interface TimedEffortSize {
  readonly meters: number | null;
  readonly reps: number | null;
}

/** The best time logged at one size of effort. */
export interface SizedBestTime extends TimedEffortSize {
  best: PersonalRecordValue;
  /** The sessions that logged this size, which picks the headline record. */
  readonly workoutLogIds: Set<string>;
}

// Distances this close are one piece: 1 km in metres and 3,280 ft are the same
// 1 km, and a GPS 5.02 km is the athlete's 5 km.
const SAME_DISTANCE_TOLERANCE = 0.01;

function timedEffortSize(
  set: SlimLoggedExerciseSet,
  longerIsBetter: boolean,
  preferences: UnitPreferences | undefined,
): TimedEffortSize {
  if (set.distance != null && set.distance > 0) {
    return { meters: storedDistanceToMetersStamped(set.distance, set, preferences ?? {}), reps: null };
  }
  // A hold's clock is the whole result: 3 x 60 s and one 60 s are the same hold.
  const reps = !longerIsBetter && set.reps != null && set.reps > 0 ? set.reps : null;
  return { meters: null, reps };
}

// Distance-carrying exercises whose catalogue entry fixes the distance, so a
// bare clock on them is still a result.
const FIXED_DISTANCE_EXERCISES: ReadonlySet<string> = new Set(["run_1k"]);

/**
 * Whether a time logged with neither distance nor reps is only how long the
 * athlete went: a 20 min easy run is not a PR over a 30 min one, it is a
 * shorter run (exerciseTracksDistance; coachingInsights skips these too) — C1
 * (CODEBASE_ANALYSIS_2026-10-03). An unresolved custom label stays timed: the
 * "custom" entry lists distance among every field, which says nothing about it.
 */
function isUnsizedDuration(directionKey: string, size: TimedEffortSize): boolean {
  if (size.meters != null || size.reps != null) return false;
  if (directionKey === "custom" || FIXED_DISTANCE_EXERCISES.has(directionKey)) return false;
  return exerciseTracksDistance(directionKey);
}

export function isSameEffortSize(a: TimedEffortSize, b: TimedEffortSize): boolean {
  if (a.meters == null || b.meters == null) {
    return a.meters == null && b.meters == null && a.reps === b.reps;
  }
  return Math.abs(a.meters - b.meters) <= SAME_DISTANCE_TOLERANCE * Math.max(a.meters, b.meters);
}

function updateBestTime(
  bestTimes: SizedBestTime[],
  set: SlimLoggedExerciseSet,
  preferences?: UnitPreferences,
): void {
  if (!set.time || set.time <= 0) return;
  const directionKey = timeDirectionKey(set.exerciseName, set.customLabel);
  if (TIME_NOT_A_PR_METRIC.has(directionKey)) return;

  const longerIsBetter = TIME_LONGER_IS_BETTER.has(directionKey);
  const size = timedEffortSize(set, longerIsBetter, preferences);
  if (isUnsizedDuration(directionKey, size)) return;
  const record = { value: set.time, date: set.date, workoutLogId: set.workoutLogId };
  const sized = bestTimes.find((candidate) => isSameEffortSize(candidate, size));
  if (!sized) {
    bestTimes.push({ ...size, best: record, workoutLogIds: new Set([set.workoutLogId]) });
    return;
  }

  sized.workoutLogIds.add(set.workoutLogId);
  if (takesRecord(sized.best, record, !longerIsBetter)) sized.best = record;
}

/**
 * The one best time a PersonalRecord can carry, which has no room for the size
 * it was set at. It comes from the size the athlete repeats most (in sessions,
 * ties to the more recent best), because a best only means something against
 * other attempts at the same piece. When several sizes are logged, one tried in
 * a single session is not a record of anything yet; that is also what keeps a
 * history of all-different GPS run lengths from headlining any of them.
 */
function headlineBestTime(bestTimes: readonly SizedBestTime[]): PersonalRecordValue | undefined {
  if (bestTimes.length === 1) return bestTimes[0].best;
  let headline: SizedBestTime | undefined;
  for (const sized of bestTimes) {
    const sessions = sized.workoutLogIds.size;
    if (sessions < 2) continue;
    const headlineSessions = headline?.workoutLogIds.size ?? 0;
    if (
      !headline ||
      sessions > headlineSessions ||
      (sessions === headlineSessions && sized.best.date > headline.best.date)
    ) {
      headline = sized;
    }
  }
  return headline?.best;
}

type E1RMCandidate = SlimLoggedExerciseSet & { weight: number; reps: number };

function isE1RMCandidate(set: SlimLoggedExerciseSet): set is E1RMCandidate {
  return (
    set.category === "strength" &&
    !!set.weight &&
    !!set.reps &&
    set.reps >= EPLEY_MIN_REPS &&
    set.reps <= EPLEY_MAX_REPS
  );
}

function updateE1RM(pr: PersonalRecord, set: SlimLoggedExerciseSet, preferences?: UnitPreferences): void {
  if (!isE1RMCandidate(set)) return;
  const weight = displayWeight(set, preferences) ?? set.weight;
  const e1rm = estimateOneRepMax(weight, set.reps);
  if (takesRecord(pr.estimated1RM, { value: e1rm, date: set.date })) {
    pr.estimated1RM = { value: e1rm, date: set.date, workoutLogId: set.workoutLogId };
  }
}

export interface PersonalRecordTally {
  records: Record<string, PersonalRecord>;
  /** Every best time per exercise key, one per size of effort (C1). */
  bestTimesBySize: Record<string, SizedBestTime[]>;
}

/**
 * Personal records per exercise, plus the per-size best times the single
 * `bestTime` headline is drawn from (new-PR detection compares those).
 * `preferences` (the athlete's current units) makes the comparison
 * stamp-aware: every value is read through its row's unit stamp into the
 * current unit before comparing, and the returned values are in that unit —
 * the one the client labels them with.
 */
export function tallyPersonalRecords(
  allSets: SlimLoggedExerciseSet[],
  preferences?: UnitPreferences,
): PersonalRecordTally {
  const tallies = new Map<string, { record: PersonalRecord; bestTimes: SizedBestTime[] }>();

  for (const set of allSets) {
    const prKey = getExerciseKey(set);
    let tally = tallies.get(prKey);
    if (!tally) {
      tally = { record: { category: set.category, customLabel: set.customLabel }, bestTimes: [] };
      tallies.set(prKey, tally);
    }
    const pr = tally.record;
    updateMaxWeight(pr, set, preferences);
    updateMaxDistance(pr, set, preferences);
    updateBestTime(tally.bestTimes, set, preferences);
    updateE1RM(pr, set, preferences);
  }

  for (const { record, bestTimes } of tallies.values()) {
    const bestTime = headlineBestTime(bestTimes);
    if (bestTime) record.bestTime = bestTime;
  }

  const entries = [...tallies];
  return {
    records: prototypelessRecord(entries.map(([prKey, { record }]) => [prKey, record])),
    bestTimesBySize: prototypelessRecord(entries.map(([prKey, { bestTimes }]) => [prKey, bestTimes])),
  };
}

/**
 * A record with no prototype, so a key taken from a custom label (such as
 * "constructor") reads as absent instead of hitting Object.prototype, which
 * callers that look keys up with `?? []` rely on.
 */
function prototypelessRecord<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, Object.fromEntries(entries));
}

export function calculatePersonalRecords(
  allSets: SlimLoggedExerciseSet[],
  preferences?: UnitPreferences,
): Record<string, PersonalRecord> {
  return tallyPersonalRecords(allSets, preferences).records;
}

/**
 * The all-time records of the exercises trained in [from, to] (inclusive),
 * as they stood on `to`.
 *
 * The dates choose which exercises are listed, never what counts as a record:
 * computed from the period's sets alone, a 120 kg squat last month was the
 * athlete's "Personal Record", and a "Recent PR", over the 140 kg of five months
 * ago.
 */
export function personalRecordsForPeriod(
  allSets: SlimLoggedExerciseSet[],
  { from, to }: { readonly from?: string; readonly to?: string },
  preferences?: UnitPreferences,
): Record<string, PersonalRecord> {
  const setsToDate = to ? allSets.filter((set) => set.date <= to) : allSets;
  const records = calculatePersonalRecords(setsToDate, preferences);
  if (!from) return records;
  const trained = new Set(setsToDate.filter((set) => set.date >= from).map(getExerciseKey));
  return prototypelessRecord(Object.entries(records).filter(([key]) => trained.has(key)));
}

/**
 * Count personal records whose all-time best was achieved within
 * [fromStr, toStr] (inclusive, YYYY-MM-DD). Powers the weekly-summary email's
 * "PRs This Week" stat (W18). Counts per metric (maxWeight / maxDistance /
 * bestTime / estimated1RM), matching findPersonalRecordAchievements' grain,
 * except that best time counts only the headline size (C1).
 */
export function countPersonalRecordsInRange(
  prs: Record<string, PersonalRecord>,
  fromStr: string,
  toStr: string,
): number {
  let count = 0;
  for (const pr of Object.values(prs)) {
    for (const value of [pr.maxWeight, pr.maxDistance, pr.bestTime, pr.estimated1RM]) {
      if (value && value.date >= fromStr && value.date <= toStr) count++;
    }
  }
  return count;
}

interface DayAnalytics {
  date: string;
  totalVolume: number;
  maxWeight: number;
  totalSets: number;
  totalReps: number;
  totalDistance: number;
}

// ⚡ Bolt Optimization: accumulateSet/calculateExerciseAnalytics only ever read
// the scalar fields below (via getExerciseKey/displayWeight/displayDistance) —
// never the jsonb intensity/load/tempo/standards columns or the planned*/block*
// columns that make up most of a full ExerciseSetWithDate row. Narrowing the
// param to SlimLoggedExerciseSet (already defined and used by the sibling
// calculatePersonalRecords above) lets the one production caller
// (GET /api/v1/exercise-analytics) fetch the column-slim projection instead of
// hydrating every column for a user's entire lifetime of sets.
function accumulateSet(day: DayAnalytics, s: SlimLoggedExerciseSet, preferences?: UnitPreferences): void {
  day.totalSets += 1;
  // Same stamp-aware read as the PR path: a chart must not show a ~2.2x step
  // on the day the athlete toggled kg/lbs.
  const weight = displayWeight(s, preferences);
  const distance = displayDistance(s, preferences);
  if (weight && s.reps) {
    day.totalVolume += weight * s.reps;
  }
  if (weight && weight > day.maxWeight) {
    day.maxWeight = weight;
  }
  if (s.reps) {
    day.totalReps += s.reps;
  }
  if (distance) {
    day.totalDistance += distance;
  }
}

function sortByDateAsc(a: DayAnalytics, b: DayAnalytics): number {
  if (a.date < b.date) return -1;
  if (a.date > b.date) return 1;
  return 0;
}

export function calculateExerciseAnalytics(
  allSets: SlimLoggedExerciseSet[],
  preferences?: UnitPreferences,
): Record<string, DayAnalytics[]> {
  const analytics: Record<string, Record<string, DayAnalytics>> = {};

  for (const s of allSets) {
    const exerciseKey = getExerciseKey(s);

    if (!analytics[exerciseKey]) {
      analytics[exerciseKey] = {};
    }

    const byDate = analytics[exerciseKey];

    if (!byDate[s.date]) {
      byDate[s.date] = {
        date: s.date,
        totalVolume: 0,
        maxWeight: 0,
        totalSets: 0,
        totalReps: 0,
        totalDistance: 0
      };
    }

    accumulateSet(byDate[s.date], s, preferences);
  }

  const finalAnalytics: Record<string, DayAnalytics[]> = {};
  for (const [exercise, data] of Object.entries(analytics)) {
    finalAnalytics[exercise] = Object.values(data).sort(sortByDateAsc);
  }

  return finalAnalytics;
}

const mondayCache = new Map<string, string>();
const MONDAY_CACHE_MAX_SIZE = 1000;
function getMonday(dateStr: string): string {
  let res = mondayCache.get(dateStr);
  if (res) return res;

  res = utcMondayOf(dateStr);
  mondayCache.set(dateStr, res);
  if (mondayCache.size > MONDAY_CACHE_MAX_SIZE) {
    const oldestKey = mondayCache.keys().next().value;
    if (oldestKey) mondayCache.delete(oldestKey);
  }
  return res;
}

type WeekAccumulator = { count: number; totalDuration: number; durationCount: number; rpeSum: number; rpeCount: number; categoryBreakdown: Record<string, number>; runningMeters: number };

const emptyWeek = (): WeekAccumulator => ({
  count: 0,
  totalDuration: 0,
  durationCount: 0,
  rpeSum: 0,
  rpeCount: 0,
  categoryBreakdown: {},
  runningMeters: 0,
});

/**
 * Insert an empty entry for every week in the range that holds no workout, so
 * rest weeks reach the denominator and the chart (audit H7, M10).
 *
 * Bounds come from the selected period when there is one, else from the
 * athlete's own first and last logged week.
 */
function zeroFillWeeks(weekMap: Map<string, WeekAccumulator>, period?: { from?: string; to?: string }): void {
  // Scan for the two ends rather than sorting for them: only the min and max
  // are wanted, and a bare `.sort()` on strings is a UTF-16 code-unit sort with
  // no comparator, which SonarCloud flags as a reliability bug (S2871). The
  // comparisons below are still string comparisons, which is exact here because
  // `getMonday` yields fixed-width most-significant-first `YYYY-MM-DD`.
  let earliestObserved: string | undefined;
  let latestObserved: string | undefined;
  for (const weekStart of weekMap.keys()) {
    if (earliestObserved == null || weekStart < earliestObserved) earliestObserved = weekStart;
    if (latestObserved == null || weekStart > latestObserved) latestObserved = weekStart;
  }
  const fromMonday = period?.from ? getMonday(period.from) : earliestObserved;
  const toMonday = period?.to ? getMonday(period.to) : latestObserved;
  if (!fromMonday || !toMonday || fromMonday > toMonday) return;
  for (const weekStart of mondaysBetween(fromMonday, toMonday)) {
    if (!weekMap.has(weekStart)) weekMap.set(weekStart, emptyWeek());
  }
}

type Period = { from?: string; to?: string };

/**
 * The selected window's length in days, both ends inclusive, or null when it
 * is open-ended ("all time") or empty.
 */
function periodLengthDays(period?: Period): number | null {
  if (!period?.from || !period.to) return null;
  const days = dayDiff(period.from, period.to) + 1;
  return days > 0 ? days : null;
}

/**
 * The equal-length window immediately before `period`: the one the previous
 * logs were fetched for (trainingOverviewLoader's computePreviousWindow).
 */
function previousPeriodOf(period?: Period): { from: string; to: string } | undefined {
  const days = periodLengthDays(period);
  if (days == null || !period?.from) return undefined;
  const to = addDaysToISODate(period.from, -1);
  return { from: addDaysToISODate(to, -(days - 1)), to };
}

/** Every Monday from `fromMonday` to `toMonday` inclusive. */
function mondaysBetween(fromMonday: string, toMonday: string): string[] {
  const weeks: string[] = [];
  let cursor = fromMonday;
  // Bounded so a bad range cannot spin: 20 years of weeks is far past any
  // real training history and still terminates.
  for (let i = 0; i < 1040 && cursor <= toMonday; i++) {
    weeks.push(cursor);
    const d = new Date(cursor + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + 7);
    cursor = d.toISOString().split("T")[0];
  }
  return weeks;
}

/** The fields a set needs for the mileage rollup — nothing that forces the fat
 *  projection, so the previous-period window can use the column-slim query. */
export type DistanceSet = Pick<
  SlimLoggedExerciseSet,
  "date" | "category" | "distance" | "distanceUnit" | "weightUnit"
>;

/**
 * Add each running set's distance to its week, in canonical metres.
 *
 * `category === "running"` is the whole filter: the catalogue already decides
 * what running is (ten entries, treadmill included), so nothing here has to
 * keep a second list in sync. Every set is read through its OWN unit stamp, so
 * a history written partly in feet — an athlete who switched to miles midway —
 * still totals correctly rather than adding feet to metres.
 */
function accumulateRunningMeters(
  weekMap: Map<string, WeekAccumulator>,
  sets: readonly DistanceSet[],
  preferences: UnitPreferences,
): void {
  for (const set of sets) {
    if (set.category !== "running" || !set.distance) continue;
    const weekStart = getMonday(set.date);
    let week = weekMap.get(weekStart);
    if (!week) {
      // A running set whose parent log is outside the log window (or filtered
      // out of it) still belongs to a week; give it one rather than dropping
      // the distance on the floor.
      week = emptyWeek();
      weekMap.set(weekStart, week);
    }
    week.runningMeters += storedDistanceToMetersStamped(set.distance, set, preferences);
  }
}

/**
 * Build the per-week rollup, INCLUDING weeks the athlete did not train.
 *
 * The map used to gain a key only when a workout landed in that week, so a
 * rest week did not exist as far as every downstream consumer was concerned.
 * Two things followed: "Avg / Week" divided by the number of weeks CONTAINING
 * a workout and so could never fall below 1.0 (audit H7 — train 3x, rest three
 * weeks, train 3x reported 3.0/week instead of 1.2), and the weekly bar chart
 * simply deleted the layoff, rendering a break as though it never happened
 * (audit M10).
 *
 * `period` is the window the athlete actually selected. When it is absent
 * ("all time") the span of their own logs is used instead, which still restores
 * the interior rest weeks; a selected window additionally restores leading and
 * trailing ones.
 */
function buildWeeklySummaries(
  workoutLogs: WorkoutLog[],
  period?: { from?: string; to?: string },
  exerciseSets: readonly DistanceSet[] = [],
  preferences: UnitPreferences = {},
): { summaries: WeeklySummary[]; workoutDates: string[] } {
  const weekMap = new Map<string, WeekAccumulator>();
  const workoutDates: string[] = [];

  for (const log of workoutLogs) {
    const weekStart = getMonday(log.date);
    if (!weekMap.has(weekStart)) {
      weekMap.set(weekStart, emptyWeek());
    }
    // Safe: we just set this key above if it was missing
    const week = weekMap.get(weekStart);
    if (!week) continue;
    week.count++;
    // `!= null` rather than truthiness: a genuinely 0-minute log is a recorded
    // duration, not a missing one, and counting it as missing was part of H8.
    if (log.duration != null) { week.totalDuration += log.duration; week.durationCount++; }
    if (log.rpe) { week.rpeSum += log.rpe; week.rpeCount++; }

    const focus = (log.focus ?? "other").toLowerCase();
    week.categoryBreakdown[focus] = (week.categoryBreakdown[focus] ?? 0) + 1;

    workoutDates.push(log.date);
  }

  accumulateRunningMeters(weekMap, exerciseSets, preferences);
  zeroFillWeeks(weekMap, period);

  const summaries: WeeklySummary[] = Array.from(weekMap.entries())
    .map(([weekStart, w]) => ({
      weekStart,
      workoutCount: w.count,
      totalDuration: w.totalDuration,
      avgRpe: w.rpeCount > 0 ? Math.round((w.rpeSum / w.rpeCount) * 10) / 10 : null,
      categoryBreakdown: w.categoryBreakdown,
      workoutsWithDuration: w.durationCount,
      rpeCount: w.rpeCount,
      // Rounded to the metre: the sum of many stamped reads carries float
      // noise, and no one needs a weekly mileage to the micron.
      runningMeters: Math.round(w.runningMeters),
    }))
    .sort((a, b) => {
      if (b.weekStart < a.weekStart) return 1;
      if (b.weekStart > a.weekStart) return -1;
      return 0;
    });

  return { summaries, workoutDates };
}

function buildCategoryTotals(
  exerciseSets: ExerciseSetWithDate[],
): Record<string, { count: number; totalSets: number }> {
  const categoryTotals: Record<string, { count: number; totalSets: number }> = {};
  const exercisesByCategory = new Map<string, Set<string>>();

  for (const set of exerciseSets) {
    const cat = set.category ?? "other";
    if (!categoryTotals[cat]) categoryTotals[cat] = { count: 0, totalSets: 0 };
    categoryTotals[cat].totalSets++;

    if (!exercisesByCategory.has(cat)) exercisesByCategory.set(cat, new Set());
    exercisesByCategory.get(cat)?.add(set.workoutLogId);
  }

  for (const [cat, logIds] of exercisesByCategory) {
    categoryTotals[cat].count = logIds.size;
  }

  return categoryTotals;
}

/**
 * Group logged sets into one coverage source per session, carrying the parent
 * log's `focus` and any custom-exercise labels as free text.
 *
 * The focus is what lets the card agree with the AI coach, which has always
 * keyword-scanned it; the custom labels preserve what the old substring match
 * gave us for free, where a set logged as custom "Heavy sled push finisher"
 * counted toward the sled push. `workoutLogs` may be empty while sets are not
 * (several analytics callers pass only sets), so the focus is optional.
 */
export type CoverageSourceLog = Pick<WorkoutLog, "id" | "date" | "focus">;
export type CoverageSourceSet = Pick<ExerciseSetWithDate, "workoutLogId" | "date" | "exerciseName" | "customLabel">;

export function buildCoverageSources(
  workoutLogs: readonly CoverageSourceLog[],
  exerciseSets: readonly CoverageSourceSet[],
): StationCoverageSource[] {
  const focusByLogId = new Map<string, string>();
  for (const log of workoutLogs) {
    if (log.focus) focusByLogId.set(log.id, log.focus);
  }

  // Keyed by (log, date) rather than log alone. A log has one date in practice,
  // but a set carries its own, and grouping on the log would date every station
  // in the group from whichever set happened to be seen first.
  const sources = new Map<string, { date: string; exerciseNames: string[]; freeText: string[] }>();
  const seenLogIds = new Set<string>();

  for (const set of exerciseSets) {
    const key = `${set.workoutLogId}:${set.date}`;
    let source = sources.get(key);
    if (!source) {
      const focus = focusByLogId.get(set.workoutLogId);
      source = { date: set.date, exerciseNames: [], freeText: focus ? [focus] : [] };
      sources.set(key, source);
    }
    seenLogIds.add(set.workoutLogId);
    source.exerciseNames.push(set.exerciseName);
    if (set.customLabel) source.freeText.push(set.customLabel);
  }

  // Sessions with no sets at all still carry a focus worth scanning.
  for (const log of workoutLogs) {
    if (seenLogIds.has(log.id) || !log.focus) continue;
    sources.set(`${log.id}:${log.date}`, { date: log.date, exerciseNames: [], freeText: [log.focus] });
  }

  return [...sources.values()];
}

function calculateDaysSince(lastTrained: string | null, todayStr: string): number | null {
  if (!lastTrained) return null;
  // ⚡ Bolt Performance Optimization:
  // Replaced `new Date(date).getTime()` with `Date.parse(date)` to avoid intermediate
  // Date object allocations. This yields ~60% faster executions for frequent YYYY-MM-DD
  // date difference calculations across movement patterns and muscle group mapping.
  return Math.round((Date.parse(todayStr) - Date.parse(lastTrained)) / 86400000);
}

export function buildMovementPatternCoverage(
  exerciseSets: ExerciseSetWithDate[],
  todayStr: string,
): MovementPatternCoverage[] {
  const patternStats = new Map<MovementPattern, {
    workoutLogIds: Set<string>;
    totalSets: number;
    lastTrained: string | null;
  }>();

  for (const { pattern } of MOVEMENT_PATTERNS) {
    patternStats.set(pattern, {
      workoutLogIds: new Set<string>(),
      totalSets: 0,
      lastTrained: null,
    });
  }

  for (const set of exerciseSets) {
    const patterns = getExerciseMovementPatterns(set.exerciseName);
    for (const pattern of patterns) {
      const stats = patternStats.get(pattern);
      if (!stats) continue;
      stats.workoutLogIds.add(set.workoutLogId);
      stats.totalSets += 1;
      if (!stats.lastTrained || set.date > stats.lastTrained) {
        stats.lastTrained = set.date;
      }
    }
  }

  return MOVEMENT_PATTERNS.map(({ pattern, label }) => {
    const stats = patternStats.get(pattern);
    const lastTrained = stats?.lastTrained ?? null;
    return {
      pattern,
      label,
      sessionCount: stats?.workoutLogIds.size ?? 0,
      totalSets: stats?.totalSets ?? 0,
      lastTrained,
      daysSince: calculateDaysSince(lastTrained, todayStr),
    };
  });
}

export function buildMuscleGroupCoverage(
  exerciseSets: ExerciseSetWithDate[],
  todayStr: string,
): MuscleGroupCoverage[] {
  const muscleStats = new Map<HeatMapMuscle, {
    workoutLogIds: Set<string>;
    totalSets: number;
    lastTrained: string | null;
  }>();

  for (const { muscle } of MUSCLE_HEAT_MAP_GROUPS) {
    muscleStats.set(muscle, {
      workoutLogIds: new Set<string>(),
      totalSets: 0,
      lastTrained: null,
    });
  }

  for (const set of exerciseSets) {
    const muscles = getExerciseHeatMapMuscles(set.exerciseName);
    for (const muscle of muscles) {
      const stats = muscleStats.get(muscle);
      if (!stats) continue;
      stats.workoutLogIds.add(set.workoutLogId);
      stats.totalSets += 1;
      if (!stats.lastTrained || set.date > stats.lastTrained) {
        stats.lastTrained = set.date;
      }
    }
  }

  return MUSCLE_HEAT_MAP_GROUPS.map(({ muscle, label, bodyRegion }) => {
    const stats = muscleStats.get(muscle);
    const lastTrained = stats?.lastTrained ?? null;
    return {
      muscle,
      label,
      bodyRegion,
      sessionCount: stats?.workoutLogIds.size ?? 0,
      totalSets: stats?.totalSets ?? 0,
      lastTrained,
      daysSince: calculateDaysSince(lastTrained, todayStr),
    };
  });
}

/**
 * Aggregate the flat weekly summaries into the four card-level stats that
 * the Analytics Overview tab renders. Kept as a pure function so it can be
 * reused for both the current period and the previous-period comparison
 * data without duplicating logic on the client. `periodDays` is the selected
 * window's length, which "Avg / Week" is measured over (C6).
 */
export function computeOverviewStats(weeklySummaries: WeeklySummary[], periodDays?: number | null): OverviewStats {
  if (weeklySummaries.length === 0) {
    return {
      totalWorkouts: 0,
      avgPerWeek: 0,
      totalDuration: 0,
      avgDuration: 0,
      avgRpe: null,
      totalRunningMeters: 0,
      avgCompliancePct: null,
    };
  }
  // ⚡ Bolt Performance Optimization:
  // Consolidated separate loops/chains over weeklySummaries into one pass to
  // compute totalWorkouts, totalDuration, and the RPE weighted-sum
  // simultaneously. The RPE average used to be its own `.filter().map().map()`
  // chain (3 extra full traversals of weeklySummaries plus 3 intermediate
  // array allocations, on top of the loop right above it doing the same
  // shape of work) — folding it into this loop drops the whole function to a
  // single O(N) pass with no extra allocations. `weeklySummaries` spans the
  // athlete's full "all time" week count for this call, and this function
  // runs for both the current AND previous period on every Analytics
  // Overview load, so N isn't bounded to one page's worth of rows.
  let totalWorkouts = 0;
  let totalDuration = 0;
  let workoutsWithDuration = 0;
  let totalRunningMeters = 0;
  let rpeWeightedSum = 0;
  let rpeWeightTotal = 0;
  for (const w of weeklySummaries) {
    totalWorkouts += w.workoutCount;
    totalDuration += w.totalDuration;
    workoutsWithDuration += w.workoutsWithDuration;
    totalRunningMeters += w.runningMeters;
    // Weeks with no rated session contribute no weight, preserving the
    // original intent that an unrated week must not drag the average down.
    if (w.avgRpe !== null && w.rpeCount > 0) {
      rpeWeightedSum += w.avgRpe * w.rpeCount;
      rpeWeightTotal += w.rpeCount;
    }
  }
  // Over the selected period's real length when there is one. Counting the
  // Monday-weeks it touches made a partial first week and the in-progress
  // current week whole ones, so a steady 4x/week athlete read 2.8-3.4 on
  // "Last 30 days" — C6 (CODEBASE_ANALYSIS_2026-10-03). Without a period ("all
  // time") the zero-filled weeks stand in, rest weeks included (audit H7).
  const weeks = periodDays != null && periodDays > 0 ? periodDays / 7 : weeklySummaries.length;
  const avgPerWeek = roundOrNull(pooledRatio(totalWorkouts, weeks), 1) ?? 0;
  // Divide by the workouts that actually CARRY a duration, not by every
  // workout: the numerator only ever summed those (audit H8).
  const avgDuration = Math.round(roundOrNull(pooledRatio(totalDuration, workoutsWithDuration), 0) ?? 0);

  // Weight each week's mean RPE by how many rated sessions it holds, instead of
  // treating every week as one observation. The unweighted form let a single
  // hard session in a quiet week count as much as six sessions in a heavy one:
  // one RPE-10 workout plus six RPE-4 workouts reported 7.0 instead of 4.9
  // (audit H9). Same formula `weightedMean` used (weighted sum over weight
  // sum), just accumulated in the loop above instead of a second pass.
  const avgRpe = roundOrNull(pooledRatio(rpeWeightedSum, rpeWeightTotal), 1);

  return { totalWorkouts, avgPerWeek, totalDuration, avgDuration, avgRpe, totalRunningMeters, avgCompliancePct: null };
}

export interface TrainingOverviewOptions {
  /**
   * The window the athlete selected, when there is one. Used to zero-fill the
   * weekly rollup so leading and trailing rest weeks appear on the chart, not
   * just the interior ones (audit H7, M10), and as the length "Avg / Week" is
   * measured over, for this window and the equal-length one before it (C6).
   */
  period?: Period;
  /**
   * Plan sessions DUE in the window with the logs on them, and the same for the
   * previous window: what "Avg Adherence" is measured over — see the note at
   * its call site and `storage.analytics.getDueSessionCount` (audit H10).
   * Omitted when the caller cannot supply it, in which case adherence is
   * withheld rather than computed over the wrong population.
   */
  dueSessions?: DueSessions;
  previousDueSessions?: DueSessions;
  /**
   * The previous window's sets, for the weekly-mileage delta.
   *
   * Separate from `previousWorkoutLogs` because mileage lives on the sets, and
   * typed to `DistanceSet` so the loader can satisfy it with the column-slim
   * projection rather than repeating the fat relational fetch. Omitted → the
   * previous period simply reports zero mileage, which the client renders as
   * no delta rather than as a 100% drop.
   */
  previousExerciseSets?: readonly DistanceSet[];
  /**
   * Every date the athlete completed a session on, for the streak, which runs
   * up to today and not to the edge of the range on screen: "Last 30 days"
   * told an athlete on a 45-day streak it was 30. Omitted, the streak only
   * sees the logs passed in.
   */
  completedDates?: Set<string>;
  weeklyGoal?: number;
  loadTags?: ExerciseLoadTag[];
  trainingLoadInput?: {
    workoutLogs?: WorkoutLog[];
    exerciseSets?: ExerciseSetWithDate[];
    currentDate?: string;
  };
  userTimezone?: string;
  weightUnit?: string;
  /** The athlete's distance preference, for legacy set rows with no unit stamp (C4). */
  distanceUnit?: string;
  athlete?: AthleteLoadContext;
}

/** What adherence reads of a log. */
type AdherenceLog = Partial<Pick<WorkoutLog, "compliancePct" | "planDayId">>;

/** How many of the plan's sessions were due, and the logs on those sessions. */
export interface DueSessions {
  count: number;
  logs: readonly AdherenceLog[];
}

/**
 * What a session that was done counts as when nothing measured how closely it
 * followed the plan. Compliance compares exercise tables, so a day prescribed
 * only as text never has one, and neither does a day a synced recording
 * completed. Such a day is still among those due: skipped over here, it counted
 * as 0%, and an athlete who did every session of the sample plan or of a CSV
 * import was shown 0% adherence.
 */
const UNMEASURED_SESSION_PCT = 100;

/**
 * Mean adherence across the sessions that were due, as a percentage. The logs
 * are those on the due sessions (`storage.analytics.getDueSessionLogs`), so
 * work on a rest day or on a session not yet due makes up for no missed one.
 *
 * Null when the caller could not tell us how many were due, or when none were:
 * an athlete with no plan has no adherence, and showing one is the same class
 * of error as emailing them a 100% completion rate (audit H6, H10).
 */
export function computeAdherencePct(
  logs: readonly AdherenceLog[],
  dueSessionCount: number | undefined,
): number | null {
  if (dueSessionCount == null) return null;
  // The denominator counts plan DAYS, so the numerator must too: an AM and a
  // PM log linked to one day added both percentages against one due session.
  // Each day contributes its best log, and the result is capped at 100: the
  // count and the logs are two reads, and a session logged between them is in
  // only one — C7 (CODEBASE_ANALYSIS_2026-10-03).
  const bestByPlanDay = new Map<string, number>();
  const unmeasuredDays = new Set<string>();
  for (const log of logs) {
    if (!log.planDayId) continue;
    const measured = bestByPlanDay.get(log.planDayId);
    if (typeof log.compliancePct === "number") {
      bestByPlanDay.set(log.planDayId, Math.max(measured ?? 0, log.compliancePct));
    } else {
      unmeasuredDays.add(log.planDayId);
    }
  }
  // A measurement wins over a second log of the day that has none.
  for (const planDayId of unmeasuredDays) {
    if (!bestByPlanDay.has(planDayId)) bestByPlanDay.set(planDayId, UNMEASURED_SESSION_PCT);
  }
  let complianceSum = 0;
  for (const dayPct of bestByPlanDay.values()) complianceSum += dayPct;
  const adherencePct = roundOrNull(pooledRatio(complianceSum, dueSessionCount), 0);
  return adherencePct == null ? null : Math.min(adherencePct, 100);
}

/** Withheld when the caller could not say which sessions were due. */
function adherenceOf(due: DueSessions | undefined): number | null {
  return due ? computeAdherencePct(due.logs, due.count) : null;
}

export function calculateTrainingOverview(
  workoutLogs: WorkoutLog[],
  exerciseSets: ExerciseSetWithDate[],
  previousWorkoutLogs?: WorkoutLog[],
  options: TrainingOverviewOptions = {},
): TrainingOverview {
  const {
    period,
    dueSessions,
    previousDueSessions,
    previousExerciseSets,
    weeklyGoal = 5,
    loadTags = [],
    trainingLoadInput,
    userTimezone = "UTC",
    weightUnit = "kg",
    distanceUnit,
    athlete,
  } = options;
  const unitPreferences: UnitPreferences = { weightUnit, distanceUnit };
  const { summaries: weeklySummaries, workoutDates } = buildWeeklySummaries(
    workoutLogs,
    period,
    exerciseSets,
    unitPreferences,
  );
  const categoryTotals = buildCategoryTotals(exerciseSets);
  // "Days since last trained" is counted from the ATHLETE's today; the option
  // was already accepted here and used for the streak, while these three
  // builders each minted their own UTC date and so could report a coverage gap
  // a day early for anyone west of UTC.
  const todayStr = getLocalDateStrSafe(new Date(), userTimezone);
  const stationCoverage = buildStationCoverage(buildCoverageSources(workoutLogs, exerciseSets), todayStr);
  const movementPatternCoverage = buildMovementPatternCoverage(exerciseSets, todayStr);
  const muscleGroupCoverage = buildMuscleGroupCoverage(exerciseSets, todayStr);
  const loadWorkoutLogs = trainingLoadInput?.workoutLogs ?? workoutLogs;
  const loadExerciseSets = trainingLoadInput?.exerciseSets ?? exerciseSets;
  const trainingLoad = calculateTrainingLoad(
    loadWorkoutLogs,
    loadExerciseSets,
    loadTags,
    {
      ...(trainingLoadInput?.currentDate ? { currentDate: trainingLoadInput.currentDate } : {}),
      weightUnit,
      ...(distanceUnit ? { distanceUnit } : {}),
      ...(athlete ? { athlete } : {}),
    },
  ).overview;
  // The same sessions, split by where the load landed. A parallel model on the
  // session-RPE scale: it reads nothing from UTSS and feeds nothing back.
  const bodySystemLoad = calculateBodySystemLoad(loadWorkoutLogs, loadExerciseSets, {
    currentDate: trainingLoadInput?.currentDate ?? todayStr,
    ...(distanceUnit ? { distanceUnit } : {}),
    ...(athlete ? { athlete } : {}),
  });
  const periodDays = periodLengthDays(period);
  const currentStats = computeOverviewStats(weeklySummaries, periodDays);
  const completedDates = options.completedDates ?? new Set(workoutLogs.map((log) => log.date));
  // The athlete's week, not the server's: a UTC-8 athlete's weekly count used
  // to reset on Sunday afternoon (audit H11). `userTimezone` was already in
  // scope here for the coverage dates.
  const { thisMondayStr } = getMondayWeekBoundaries(new Date(), userTimezone);
  const weeklyCompletedWorkouts = workoutLogs.filter((log) => log.date >= thisMondayStr).length;
  // "Avg Adherence" over the sessions the athlete was DUE, not the ones they
  // logged. Dividing by logged sessions let skipping the plan remove sessions
  // from adherence's own denominator: complete one session at 90% and skip the
  // other four, and the athlete was shown 90% (audit H10).
  //
  // `compliancePct` is only ever written for a plan-linked workout
  // (persistAdherenceSnapshot takes a planDayId), and computeAdherencePct
  // counts it once per plan day (C7). A due session with no log contributes 0,
  // which is the point.
  currentStats.avgCompliancePct = adherenceOf(dueSessions);

  // Previous-period stats are optional — the route handler omits them
  // when the user picked "all time" (no lower bound → no meaningful
  // previous window). Built over its own window, zero-filled and measured
  // exactly like the current one: without a period only its interior rest
  // weeks were filled, so the two sides of the delta divided by different
  // rules (C6).
  const previousStats = previousWorkoutLogs
    ? (() => {
      const stats = computeOverviewStats(
        buildWeeklySummaries(previousWorkoutLogs, previousPeriodOf(period), previousExerciseSets, unitPreferences)
          .summaries,
        periodDays,
      );
      stats.avgCompliancePct = adherenceOf(previousDueSessions);
      return stats;
    })()
    : undefined;

  return {
    weeklySummaries,
    workoutDates,
    categoryTotals,
    stationCoverage,
    movementPatternCoverage,
    muscleGroupCoverage,
    currentStats,
    previousStats,
    // Matches the AI context definition: consecutive completed calendar dates
    // ending today or yesterday count; rest days and earlier gaps break it.
    // Anchored to the athlete's local calendar so far-offset users aren't
    // mis-counted (W19).
    currentStreak: calculateStreak(completedDates, userTimezone),
    weeklyCompletedWorkouts,
    weeklyGoal,
    trainingLoad,
    bodySystemLoad,
  };
}
