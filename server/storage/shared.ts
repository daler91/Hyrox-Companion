import {
  type ExerciseSet,
  exerciseSets,
  type InsertExerciseSet,
  planDays,
  type StructureBlockInput,
  trainingPlans,
  users,
  workoutLogs,
} from "@shared/schema";
import { stampForPreferences, type UnitPreferences } from "@shared/unitConversion";
import { and, desc, eq, gte, lte, type SQL } from "drizzle-orm";

import { db, type DbExecutor } from "../db";
import { logger } from "../logger";
import { getLocalDateStrSafe } from "../timezone";

/**
 * The athlete's own calendar date — NOT the server's — degrading to UTC for an
 * unusable zone. "Today" decides whether a scheduled plan day reads as
 * `planned` or `missed` and when a superseded plan retires, so a UTC date told
 * every athlete west of UTC that today's session was already missed as soon as
 * UTC rolled over (from 17:00 for California), and retired a plan a day early.
 * Pass `executor` to read inside a transaction. One copy for the plan and
 * timeline storage and plan generation, which each had their own
 * (C-resolveUserToday, REFACTORING_REVIEW 2026-09-23).
 */
export async function resolveUserToday(userId: string, executor: DbExecutor = db): Promise<string> {
  const user = await executor.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { userTimezone: true },
  });
  return getLocalDateStrSafe(new Date(), user?.userTimezone);
}

/**
 * Whether `planDayId` names a plan day in a training plan the athlete owns:
 * the IDOR guard on plan-day reads and writes, so a caller can't reach another
 * tenant's plan. A missing or blank id owns nothing. Pass `executor` to check
 * inside a transaction. One copy for the workout and recycle-bin storage and,
 * through `storage.plans.ownsPlanDay`, the workout create route and use case,
 * which each had their own (C-ownsPlanDay, REFACTORING_REVIEW 2026-09-23).
 */
export async function ownsPlanDay(
  planDayId: string | null | undefined,
  userId: string,
  executor: DbExecutor = db,
): Promise<boolean> {
  if (!planDayId?.trim()) return false;
  const [row] = await executor
    .select({ id: planDays.id })
    .from(planDays)
    .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
    .where(and(eq(planDays.id, planDayId), eq(trainingPlans.userId, userId)))
    .limit(1);
  return Boolean(row);
}

/**
 * Maps a prescribed ExerciseSet row into an InsertExerciseSet for a workout
 * log, mirroring the prescription into both actual and planned columns.
 * Used by both copyPrescribedSetsIntoLog (workoutService) and
 * seedExerciseSetsFromPlanDay (WorkoutStorage) to ensure consistency.
 *
 * The copy keeps the prescription's unit stamp (audit L4): its numbers are
 * copied verbatim, so they are still in the unit the plan day recorded. Without
 * the stamp the copy was a legacy row, read as the CURRENT preference, so a kg
 * prescription logged by an athlete who had switched to lbs read 2.2x light
 * everywhere (D21, CODEBASE_ANALYSIS_2026-10-03). `preferences` is only the
 * fallback for an axis the source row never stamped: a pre-L4 row reads as the
 * current preference, so that is the unit the athlete saw when they logged it.
 * Required, like expandExercisesToRows' preferences, so no copy path can forget it.
 */
export function prescribedSetToLogRow(
  p: ExerciseSet,
  workoutLogId: string,
  preferences: UnitPreferences,
): InsertExerciseSet {
  const jsonValue = (value: unknown) => value as InsertExerciseSet["intensity"];
  const current = stampForPreferences(preferences);
  return {
    workoutLogId,
    planDayId: null,
    exerciseName: p.exerciseName,
    customLabel: p.customLabel,
    category: p.category,
    setNumber: p.setNumber,
    reps: p.reps,
    weight: p.weight,
    distance: p.distance,
    weightUnit: p.weightUnit ?? current.weightUnit,
    distanceUnit: p.distanceUnit ?? current.distanceUnit,
    time: p.time,
    plannedReps: p.plannedReps ?? p.reps,
    plannedWeight: p.plannedWeight ?? p.weight,
    plannedDistance: p.plannedDistance ?? p.distance,
    plannedTime: p.plannedTime ?? p.time,
    blockId: p.blockId,
    stepNumber: p.stepNumber,
    intervalMinute: p.intervalMinute,
    cycleNumber: p.cycleNumber,
    stepRole: p.stepRole,
    groupId: p.groupId,
    intensity: jsonValue(p.intensity),
    load: jsonValue(p.load),
    repMode: p.repMode,
    tempo: jsonValue(p.tempo),
    standards: jsonValue(p.standards),
    notes: p.notes,
    confidence: p.confidence,
    sortOrder: p.sortOrder,
  };
}

/**
 * Structure-step `targets` object derived from an exercise row's prescribed
 * (falling back to actual) values. Used when mirroring exercise rows into
 * structure steps — by the WorkoutStorage step-mirror sync and by the
 * workoutService structure replacement path.
 */
export function structureTargetsFromExerciseSet(
  row: ExerciseSet,
): NonNullable<StructureBlockInput["steps"][number]["targets"]> | null {
  const targets: Record<string, unknown> = {};
  const reps = row.plannedReps ?? row.reps;
  const weight = row.plannedWeight ?? row.weight;
  const distance = row.plannedDistance ?? row.distance;
  const time = row.plannedTime ?? row.time;
  if (reps != null) targets.targetReps = reps;
  if (weight != null) targets.targetWeight = weight;
  if (distance != null) targets.targetDistance = distance;
  if (time != null) targets.targetTime = time;
  return Object.keys(targets).length > 0 ? (targets) : null;
}

// This helper only walks workoutLogs → exerciseSets, so every returned row
// is a logged set with a non-null workoutLogId. The narrowed return type
// (workoutLogId: string) lets analytics/export code treat the id as present
// without re-checking — the base ExerciseSet type allows null because
// prescribed sets live under planDayId instead.
export type LoggedExerciseSetWithDate = Omit<ExerciseSet, "workoutLogId"> & {
  workoutLogId: string;
  date: string;
  /**
   * Minutes from local midnight of the parent log, when recorded.
   *
   * Carried alongside the date because `date` alone cannot separate two sessions
   * logged on the SAME day, and consumers wanting "the last session" were
   * merging them (audit M13). Optional: null on logs that never captured a time,
   * and absent on rows built before this was selected.
   */
  timeOfDayMin?: number | null;
};

// Upper bound on the number of workoutLogs rows a single analytics query
// will pull (each log fans out to its exercise_sets via the relational
// join). 5000 covers ~14 years of daily training with headroom and keeps
// analytics response memory bounded even when the user supplies no date
// range. When the cap is hit the query log emits a warning so we can
// detect users pushing past the limit and proactively offer pagination.
export const MAX_WORKOUT_LOGS_PER_QUERY = 5000;

/**
 * The scope every logged-set query shares: this athlete, optionally a date
 * window, optionally training sessions only.
 *
 * One copy so the fat and slim projections cannot drift — they must agree on
 * which sessions exist, or the PR table and the progression chart start
 * describing different histories.
 */
function loggedSetScope(
  userId: string,
  filters?: { from?: string; to?: string; onlyTraining?: boolean },
): SQL[] {
  const conditions: SQL[] = [eq(workoutLogs.userId, userId)];
  if (filters?.from) conditions.push(gte(workoutLogs.date, filters.from));
  if (filters?.to) conditions.push(lte(workoutLogs.date, filters.to));
  if (filters?.onlyTraining) conditions.push(eq(workoutLogs.countsAsTraining, true));
  return conditions;
}

export async function queryExerciseSetsWithDates(
  userId: string,
  filters?: {
    exerciseName?: string;
    from?: string;
    to?: string;
    /** Only sets belonging to sessions the athlete counts as training. Opt-in:
     *  the nutrition load calc reads every session's sets (see the note on
     *  AnalyticsStorage.getWorkoutLogsByDateRange). */
    onlyTraining?: boolean;
  }
): Promise<LoggedExerciseSetWithDate[]> {
  // Relational query: fetch the user's workout logs (with optional date range)
  // and pull their exercise sets. The output flattens sets + the parent log's
  // date to match the prior shape. An optional exerciseName filter is applied
  // at the nested-relation level so it runs in SQL.
  const conditions = loggedSetScope(userId, filters);

  const logs = await db.query.workoutLogs.findMany({
    where: and(...conditions),
    columns: { id: true, date: true, timeOfDayMin: true },
    with: {
      exerciseSets: filters?.exerciseName
        ? { where: (es, { eq: innerEq }) => innerEq(es.exerciseName, filters.exerciseName!) }
        : true,
    },
    orderBy: desc(workoutLogs.date),
    limit: MAX_WORKOUT_LOGS_PER_QUERY,
  });

  if (logs.length >= MAX_WORKOUT_LOGS_PER_QUERY) {
    logger.warn(
      { userId, limit: MAX_WORKOUT_LOGS_PER_QUERY, from: filters?.from, to: filters?.to },
      "queryExerciseSetsWithDates hit row cap — analytics may be truncated; consider narrowing the date range",
    );
  }

  const result: LoggedExerciseSetWithDate[] = [];
  for (const log of logs) {
    for (const set of log.exerciseSets) {
      result.push({ ...set, workoutLogId: log.id, date: log.date, timeOfDayMin: log.timeOfDayMin });
    }
  }
  return result;
}

/**
 * Keep only the rows belonging to the `sessionLimit` most recent dates.
 *
 * Rows arrive already ordered newest-date-first, so this is a single pass that
 * stops once it has seen enough distinct dates. Bounding *sessions* rather than
 * rows means a session's sets are never split in half.
 */
export function takeMostRecentSessions<T extends { date: string }>(
  rows: readonly T[],
  sessionLimit: number,
): T[] {
  if (sessionLimit <= 0) return [];
  const kept: T[] = [];
  const dates = new Set<string>();
  for (const row of rows) {
    if (!dates.has(row.date)) {
      if (dates.size >= sessionLimit) break;
      dates.add(row.date);
    }
    kept.push(row);
  }
  return kept;
}

// Column-slim variant for the Personal Records endpoint, which only reads a few
// scalar fields. Projecting just those (no JSON intensity/load/tempo/standards,
// no planned*/block columns) keeps the all-time PR fetch's payload + memory
// bounded. Mirrors the row cap + truncation warning above.
// The unit stamps ride along so calculatePersonalRecords can compare a
// kg-stamped row against a lbs-stamped one in ONE unit (audit L4) instead of
// comparing raw numbers across a preference switch.
export type SlimLoggedExerciseSet = Pick<
  ExerciseSet,
  | "exerciseName"
  | "customLabel"
  | "category"
  | "weight"
  | "reps"
  | "distance"
  | "time"
  | "weightUnit"
  | "distanceUnit"
> & { workoutLogId: string; date: string };

/** The distinct names of the exercises logged in [from, to] (inclusive). */
export async function queryExerciseNamesLoggedIn(
  userId: string,
  filters: { from: string; to: string; onlyTraining?: boolean },
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ exerciseName: exerciseSets.exerciseName })
    .from(exerciseSets)
    .innerJoin(workoutLogs, eq(exerciseSets.workoutLogId, workoutLogs.id))
    .where(and(...loggedSetScope(userId, filters)));
  return rows.map((row) => row.exerciseName);
}

export async function querySlimExerciseSetsWithDates(
  userId: string,
  filters?: {
    from?: string;
    to?: string;
    onlyTraining?: boolean;
    /** Only sets of these exercises. Custom exercises all share the name
     *  "custom", so asking for it returns every custom label. */
    exerciseNames?: readonly string[];
  },
): Promise<SlimLoggedExerciseSet[]> {
  const conditions = loggedSetScope(userId, filters);
  const exerciseNames = filters?.exerciseNames;

  const logs = await db.query.workoutLogs.findMany({
    where: and(...conditions),
    columns: { id: true, date: true },
    with: {
      exerciseSets: {
        columns: {
          exerciseName: true,
          customLabel: true,
          category: true,
          weight: true,
          reps: true,
          distance: true,
          time: true,
          weightUnit: true,
          distanceUnit: true,
        },
        // Runs in SQL, on idx_exercise_sets_workout_exercise.
        where: exerciseNames ? (es, { inArray }) => inArray(es.exerciseName, [...exerciseNames]) : undefined,
      },
    },
    orderBy: desc(workoutLogs.date),
    limit: MAX_WORKOUT_LOGS_PER_QUERY,
  });

  if (logs.length >= MAX_WORKOUT_LOGS_PER_QUERY) {
    logger.warn(
      { userId, limit: MAX_WORKOUT_LOGS_PER_QUERY, from: filters?.from, to: filters?.to },
      "querySlimExerciseSetsWithDates hit row cap — personal records may be truncated; consider narrowing the date range",
    );
  }

  const result: SlimLoggedExerciseSet[] = [];
  for (const log of logs) {
    for (const set of log.exerciseSets) {
      result.push({ ...set, workoutLogId: log.id, date: log.date });
    }
  }
  return result;
}
