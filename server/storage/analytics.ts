import { isRestLikePlanDay } from "@shared/planDayKind";
import {
  type ExerciseLoadTag,
  exerciseLoadTags,
  type ExerciseSet,
  type PlanDay,
  planDays,
  trainingPlans,
  type WorkoutLog,
  workoutLogs,
} from "@shared/schema";
import { resolveSessionPriority } from "@shared/sessionPriority";
import { and, asc, desc, eq, gte, ilike, inArray, lte, not, or,type SQL,sql } from "drizzle-orm";

import { db } from "../db";
import { logger } from "../logger";
import type { TrainingLoadSet } from "../services/trainingLoad/types";
import { absenceDeclaredForPlanDay, noAbsenceDeclaredForUserDate } from "./absenceGuard";
import { planDayLetGo } from "./letGoGuard";
import { planDayWithinPlanLifetime } from "./planRetirement";
import { deriveRaceDayOverride } from "./raceDayView";
import { type LoggedExerciseSetWithDate, MAX_WORKOUT_LOGS_PER_QUERY, queryExerciseNamesLoggedIn, queryExerciseSetsWithDates, querySlimExerciseSetsWithDates, type SlimLoggedExerciseSet } from "./shared";

/** A not-yet-logged plan day on a given date, as the session brief email reads it. */
export interface PlannedSessionForDate {
  /** The `plan_days` row id — what `?workout=` deep links to. */
  planDayId: string;
  focus: string;
  mainWorkout: string;
  expectedDurationMin: number | null;
  expectedRpe: number | null;
  /** Minutes after local midnight the session is planned for, when set. */
  plannedTimeOfDayMin: number | null;
  planName: string | null;
}

/** One run log, reduced to what the run-pace personalisation reads. */
export type RunPaceSample = Pick<WorkoutLog, "focus" | "avgSpeed" | "distanceMeters" | "duration">;

/**
 * The four columns the run-pace personalisation reads (`getRunPaceRatio`),
 * for logs dated `from` or later whose focus mentions "run".
 *
 * ⚡ Bolt: that ratio runs on every timeline page with an upcoming planned day
 * (most first pages) and on every planned-session estimate. It used to call
 * getWorkoutLogsByDateRange, which reads every column of every log in a 70-day
 * window, including the wide text columns (main workout, notes, the
 * prescribed copies) and the `device_activity` JSON snapshot, then kept four
 * numbers from the runs. Selecting only those columns and filtering on focus
 * in SQL leaves the non-run sessions in the database and sends a few dozen
 * bytes per run instead of the whole row.
 */
async function getRunPaceSamples(userId: string, from: string): Promise<RunPaceSample[]> {
  return await db
    .select({
      focus: workoutLogs.focus,
      avgSpeed: workoutLogs.avgSpeed,
      distanceMeters: workoutLogs.distanceMeters,
      duration: workoutLogs.duration,
    })
    .from(workoutLogs)
    // ILIKE '%run%' is the SQL form of the caller's /run/i focus test.
    .where(and(eq(workoutLogs.userId, userId), gte(workoutLogs.date, from), ilike(workoutLogs.focus, "%run%")))
    .orderBy(desc(workoutLogs.date))
    .limit(MAX_WORKOUT_LOGS_PER_QUERY);
}

/**
 * One logged set, reduced to what the training-load engine reads. Derived from
 * the engine's own input type, less the two fields it declares but never reads,
 * so a field added there fails to compile here until it is selected below. Most
 * are optional on that type, so a missing column would otherwise go unnoticed.
 */
export type TrainingLoadSetRow = { workoutLogId: string } & Pick<
  ExerciseSet,
  Exclude<keyof TrainingLoadSet, "id" | "setNumber" | "workoutLogId">
>;

/**
 * The columns `calculateTrainingLoad` reads from the sets logged in
 * `[from, to]`. Every session counts here, as in getAllExerciseSetsWithDates
 * without `onlyTraining`: the nutrition load must see walks and yoga too.
 *
 * ⚡ Bolt: the nutrition load read all 30-odd `exercise_sets` columns, notes and
 * four JSON ones included. On local Postgres 16, 750 sets over 70 days went from
 * 486 kB / 9 ms to 215 kB / 5 ms. Keep the relational (per-workout lateral)
 * query: a flat join was faster on a large table but slower than the full rows
 * on a small one, where Postgres hash-joins the whole `exercise_sets` table.
 */
async function getTrainingLoadSets(userId: string, from: string, to: string): Promise<TrainingLoadSetRow[]> {
  const logs = await db.query.workoutLogs.findMany({
    where: and(eq(workoutLogs.userId, userId), gte(workoutLogs.date, from), lte(workoutLogs.date, to)),
    columns: { id: true },
    with: {
      exerciseSets: {
        columns: {
          exerciseName: true,
          customLabel: true,
          category: true,
          reps: true,
          weight: true,
          distance: true,
          time: true,
          plannedReps: true,
          plannedWeight: true,
          plannedDistance: true,
          plannedTime: true,
          weightUnit: true,
          distanceUnit: true,
        },
      },
    },
    orderBy: desc(workoutLogs.date),
    // The same cap, on the same newest-first order, as getWorkoutLogsByDateRange,
    // which the load calculation reads beside this and which warns when it is hit.
    limit: MAX_WORKOUT_LOGS_PER_QUERY,
  });
  return logs.flatMap((log) => log.exerciseSets.map((set) => ({ ...set, workoutLogId: log.id })));
}

/**
 * The plan days that are sessions: every row but the rest days. Tested here
 * rather than in SQL so that there is one rule for what a rest day is.
 */
function sessionsOnly<T extends Pick<PlanDay, "focus" | "mainWorkout">>(days: readonly T[]): T[] {
  return days.filter((day) => !isRestLikePlanDay(day.focus, day.mainWorkout));
}

function countDays(rows: readonly { count: number }[]): number {
  return rows.reduce((total, row) => total + row.count, 0);
}

/** A planned session a day's meals are fuelled for. */
export interface PlannedDayToFuel {
  /** Whose exercises describe the session; null when the race replaces them. */
  planDayId: string | null;
  focus: string;
  expectedDurationMin: number | null;
  expectedRpe: number | null;
  plannedTimeOfDayMin: number | null;
}

/** A log on a session that was due, as adherence reads it. */
export type DueSessionLog = { planDayId: string; compliancePct: number | null };

/**
 * The plan days due in [from, to]; {@link AnalyticsStorage.getDueSessionCount}
 * says what due means. Rest days are left to the caller ({@link sessionsOnly}).
 */
function dueSession(userId: string, from: string, to: string, dueThrough: string): SQL | undefined {
  return and(
    eq(trainingPlans.userId, userId),
    sql`${planDays.scheduledDate} >= ${from}`,
    sql`${planDays.scheduledDate} <= ${to}`,
    planDayWithinPlanLifetime(),
    or(
      inArray(planDays.status, ["completed", "missed", "skipped"]),
      and(eq(planDays.status, "planned"), sql`${planDays.scheduledDate} <= ${dueThrough}`),
    ),
    not(planDayLetGo()),
    not(absenceDeclaredForPlanDay(db, userId)),
  );
}

export class AnalyticsStorage {
  // ⚡ Bolt Performance Optimization: exercise_load_tags is static reference
  // data (per-exercise biomechanical multipliers, keyed by exerciseName) with
  // no runtime write path anywhere in the app — it's only ever populated by a
  // migration, so it cannot go stale for the life of this process. Despite
  // that, every AI coach-turn context build, nutrition daily-load calc (x2),
  // race prediction, plan generation, and the training overview loader each
  // fire their own unfiltered `SELECT * FROM exercise_load_tags` on every
  // call — often several of those on the very same request. Caching the
  // in-flight promise (not just the resolved value) means the first caller
  // after a cold start pays one query and every concurrent/later caller in
  // this process reuses it instead of issuing a fresh round trip. A failed
  // fetch clears the cache so a transient DB error doesn't pin a rejection
  // forever. Callers only ever read the array (see calculateTrainingLoad's
  // `readonly ExerciseLoadTag[]` param), so sharing one reference is safe.
  private loadTagsCache: Promise<ExerciseLoadTag[]> | null = null;

  async getExerciseLoadTags(): Promise<ExerciseLoadTag[]> {
    this.loadTagsCache ??= this.fetchExerciseLoadTags();
    try {
      return await this.loadTagsCache;
    } catch (err) {
      this.loadTagsCache = null;
      throw err;
    }
  }

  private async fetchExerciseLoadTags(): Promise<ExerciseLoadTag[]> {
    return await db.select().from(exerciseLoadTags);
  }

  /** `onlyTraining` — see the note on getWorkoutLogsByDateRange; opt-in for the
   *  same reason (the nutrition load calc reads every session's sets). */
  async getAllExerciseSetsWithDates(
    userId: string,
    from?: string,
    to?: string,
    options?: { onlyTraining?: boolean },
  ): Promise<LoggedExerciseSetWithDate[]> {
    return await queryExerciseSetsWithDates(userId, { from, to, onlyTraining: options?.onlyTraining });
  }

  // Column-slim fetch for the Personal Records endpoint (only the fields
  // calculatePersonalRecords reads), so the all-time PR query doesn't hydrate
  // full set rows (incl. JSON columns) for tens of thousands of sets.
  // `exerciseNames` narrows it further for a caller that only judges those.
  async getExerciseSetsForPersonalRecords(
    userId: string,
    from?: string,
    to?: string,
    options?: { onlyTraining?: boolean; exerciseNames?: readonly string[] },
  ): Promise<SlimLoggedExerciseSet[]> {
    return await querySlimExerciseSetsWithDates(userId, { from, to, ...options });
  }

  /**
   * The sets needed to find the all-time records dated in [from, to]: the full
   * history, but only of the exercises logged in that range. No other exercise
   * can hold a record dated in it.
   *
   * ⚡ Bolt: two queries on purpose. With the names as a subquery Postgres can't
   * see how few there are, and the read was no faster than the whole history.
   */
  async getExerciseSetsForRecordsInRange(
    userId: string,
    from: string,
    to: string,
    options?: { onlyTraining?: boolean },
  ): Promise<SlimLoggedExerciseSet[]> {
    const exerciseNames = await queryExerciseNamesLoggedIn(userId, { from, to, ...options });
    if (exerciseNames.length === 0) return [];
    return await querySlimExerciseSetsWithDates(userId, { ...options, exerciseNames });
  }

  /**
   * `onlyTraining` drops the sessions the athlete does not count as training
   * (walks, yoga, commutes — see `workout_logs.counts_as_training`).
   *
   * OPT-IN, and it has to stay that way: this one method feeds the training
   * overview, the weekly review, the home card, the AI context AND the
   * nutrition energy balance, and the last of those must keep seeing every
   * session. A walk's calories are real expenditure; filtering them here by
   * default would silently corrupt the day's energy balance
   * (services/nutrition/energy.ts reads `calories` off this same call).
   */
  async getWorkoutLogsByDateRange(
    userId: string,
    from?: string,
    to?: string,
    options?: { onlyTraining?: boolean },
  ): Promise<WorkoutLog[]> {
    const conditions: SQL[] = [eq(workoutLogs.userId, userId)];
    if (from) conditions.push(gte(workoutLogs.date, from));
    if (to) conditions.push(lte(workoutLogs.date, to));
    if (options?.onlyTraining) conditions.push(eq(workoutLogs.countsAsTraining, true));

    // Cap the result like its sibling queryExerciseSetsWithDates (W10): the
    // "all time" analytics view passes no date range, so without a limit this
    // returns the user's entire workout_logs table. 5000 covers ~14 years of
    // daily training; warn on truncation so we can offer pagination if hit.
    const logs = await db
      .select()
      .from(workoutLogs)
      .where(and(...conditions))
      .orderBy(desc(workoutLogs.date))
      .limit(MAX_WORKOUT_LOGS_PER_QUERY);

    if (logs.length >= MAX_WORKOUT_LOGS_PER_QUERY) {
      // userId is the app-wide
      // correlation id; limit is a constant and from/to are date strings. No
      // PII or secrets (mirrors the sibling warn in storage/shared.ts).
      // bearer:disable javascript_lang_logger_leak
      logger.warn(
        { userId, limit: MAX_WORKOUT_LOGS_PER_QUERY, from, to },
        "getWorkoutLogsByDateRange hit row cap — analytics may be truncated; consider narrowing the date range",
      );
    }

    return logs;
  }

  // Uses no instance state, so it is a module function bound here, as
  // CoachingStorage binds its own: storage.analytics.getRunPaceSamples() and
  // its mocks still work.
  readonly getRunPaceSamples = getRunPaceSamples;

  // Bound the same way as getRunPaceSamples above.
  readonly getTrainingLoadSets = getTrainingLoadSets;

  /**
   * Every plan day scheduled inside [from, to], in any status.
   *
   * The weekly review needs all four statuses from one source: counting
   * completions from `workout_logs` while counting the denominator from
   * `plan_days` is what lets a completion rate exceed 100% for an athlete who
   * trains off-plan. `getWeeklyStats` used to do exactly that and the email
   * DID turn it into a rate, so an athlete with no plan was emailed 100%
   * (audit H6); it now returns `planCompletedCount` so that rate can be built
   * from plan days alone. `skipReason` rides along so the review can show why
   * each skipped session was skipped, as the timeline and the coach's training
   * stats also do.
   *
   * User-scoped in SQL via the parent plan, like getMissedWorkoutsForDate, so
   * it stays an indexed lookup over one athlete's plans.
   *
   * Only days inside their plan's lifetime, the rule getDueSessionCount and
   * the timeline apply. A retired plan's days from `retired_on` on stay
   * `planned` for good, so after a mid-week switch the review listed the old
   * plan's remaining sessions as outstanding beside the new plan's, inflating
   * `sessionsPlanned` for a week the timeline shows without them.
   * AI17 (CODEBASE_ANALYSIS_2026-10-03)
   */
  async getPlanDaysByDateRange(
    userId: string,
    from: string,
    to: string,
  ): Promise<{ id: string; date: string; focus: string; mainWorkout: string; status: string; skipReason: string | null; priority: string | null; recovery: string | null; planName: string | null }[]> {
    const days = await db
      .select({
        id: planDays.id,
        scheduledDate: planDays.scheduledDate,
        focus: planDays.focus,
        mainWorkout: planDays.mainWorkout,
        status: planDays.status,
        skipReason: planDays.skipReason,
        priority: planDays.priority,
        recovery: planDays.recovery,
        planName: trainingPlans.name,
      })
      .from(planDays)
      .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
      .where(
        and(
          eq(trainingPlans.userId, userId),
          gte(planDays.scheduledDate, from),
          lte(planDays.scheduledDate, to),
          planDayWithinPlanLifetime(),
        ),
      );

    return days
      // scheduledDate is nullable in the schema (an unscheduled plan day), but
      // the range predicate above cannot match a NULL — the filter is for the
      // type, not for the data.
      .filter((d): d is typeof d & { scheduledDate: string } => d.scheduledDate !== null)
      .map((d) => ({
        id: d.id,
        date: d.scheduledDate,
        focus: d.focus,
        mainWorkout: d.mainWorkout,
        status: d.status ?? "planned",
        skipReason: d.skipReason,
        priority: d.priority,
        recovery: d.recovery,
        planName: d.planName,
      }));
  }

  async getMissedWorkoutsForDate(userId: string, date: string): Promise<{ planDayId: string; date: string; focus: string; mainWorkout: string; planName?: string }[]> {
    // Scoped to the plan owner in SQL via the join, not in memory: this runs
    // once per user per day (one send-missed-reminder job each), so filtering
    // after the fetch made every user's job read *every other* user's missed
    // days for that date — O(users²) rows across the daily run. The join uses
    // the existing idx_training_plans_user_id / idx_plan_days_plan_scheduled
    // indexes, so each call is now an indexed lookup over one user's plans.
    // `id` rides along so the missed-workout push can deep link straight to
    // the session (`/?workout=<planDayId>`) instead of dumping the athlete on
    // the timeline root.
    //
    // Nothing is sent for a date the athlete has declared an absence over. The
    // sweep already leaves those days `planned`, but the check is repeated here
    // rather than inferred from that: an annotation written *after* the sweep
    // ran finds the day already stored as `missed`, and "you missed yesterday's
    // session" is the worst possible thing to email someone on day two of an
    // injury they have already logged.
    //
    // Nor for a session nobody should be chased about: one the athlete already
    // let go (they can open the app before the reminder goes out), an optional
    // one (the plan does not need it back), or a rest day — "You missed: Rest"
    // was never a sentence worth sending. The tier is inferred from the title
    // for days the athlete never marked, which SQL cannot do, so that part of
    // the filter runs on the (at most a handful of) rows below.
    const days = await db
      .select({
        id: planDays.id,
        scheduledDate: planDays.scheduledDate,
        focus: planDays.focus,
        mainWorkout: planDays.mainWorkout,
        priority: planDays.priority,
        recovery: planDays.recovery,
        planName: trainingPlans.name,
      })
      .from(planDays)
      .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
      .where(
        and(
          eq(trainingPlans.userId, userId),
          eq(planDays.scheduledDate, date),
          eq(planDays.status, "missed"),
          noAbsenceDeclaredForUserDate(db, userId, date),
        ),
      );
    return days
      .filter((d) => {
        if (d.recovery === "let_go") return false;
        const priority = resolveSessionPriority(d);
        return priority !== null && priority !== "optional";
      })
      .map((d) => ({
        planDayId: d.id,
        date: d.scheduledDate || date,
        focus: d.focus,
        mainWorkout: d.mainWorkout,
        planName: d.planName || undefined,
      }));
  }

  /**
   * Planned (not-yet-logged) plan days scheduled for `date`, for the per-meal
   * fuelling targets: their expected duration/effort drive a morning session's
   * fuel anchors before the workout is logged. User-scoped in SQL via the
   * parent plan (like getMissedWorkoutsForDate); `status = 'planned'`
   * excludes completed/missed/skipped days (a completed day already has a log).
   * A retired plan's days from its cutoff on stay `planned` for good, so the
   * lifetime guard keeps them from fuelling a session the athlete no longer
   * has (AI17, CODEBASE_ANALYSIS_2026-10-03). A rest day is `planned` too, and
   * is no session to fuel: it got the pre-workout carbs of an hour's training.
   * Race day and the days around it read as the timeline shows them
   * ({@link deriveRaceDayOverride}), without the session they replace.
   */
  async getPlannedDaysForDate(userId: string, date: string): Promise<PlannedDayToFuel[]> {
    // Same join-scoping as getMissedWorkoutsForDate: this one is hit on every
    // meal-log request, where the in-memory filter made a single user's meal
    // log scan all users' planned days for that date.
    const days = await db
      .select({
        id: planDays.id,
        focus: planDays.focus,
        mainWorkout: planDays.mainWorkout,
        expectedDurationMin: planDays.expectedDurationMin,
        expectedRpe: planDays.expectedRpe,
        plannedTimeOfDayMin: planDays.plannedTimeOfDayMin,
        raceDate: trainingPlans.raceDate,
      })
      .from(planDays)
      .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
      .where(
        and(
          eq(trainingPlans.userId, userId),
          eq(planDays.scheduledDate, date),
          eq(planDays.status, "planned"),
          planDayWithinPlanLifetime(),
        ),
      );
    const shown = days.map(({ raceDate, ...day }) => {
      const race = deriveRaceDayOverride(date, raceDate);
      if (!race) return { ...day, planDayId: day.id };
      const { focus, mainWorkout } = race;
      return { ...day, focus, mainWorkout, planDayId: null, expectedDurationMin: null, expectedRpe: null };
    });
    return sessionsOnly(shown).map((d) => ({
      planDayId: d.planDayId,
      focus: d.focus,
      expectedDurationMin: d.expectedDurationMin,
      expectedRpe: d.expectedRpe,
      plannedTimeOfDayMin: d.plannedTimeOfDayMin,
    }));
  }

  /**
   * The sessions still `planned` on `date`, for the session brief email.
   *
   * A sibling of getPlannedDaysForDate rather than an extension of it: that
   * one feeds the per-meal fuel targets and must keep its shape. This one
   * carries the id (for the deep link), the workout text and the plan name,
   * and applies two guards the brief needs and the fuel targets do not —
   * days of a retired plan are not proposed (planDayWithinPlanLifetime), and
   * nothing is proposed on a date the athlete has declared an absence over,
   * the same rule getMissedWorkoutsForDate applies to the missed reminder.
   */
  async getPlannedSessionsForDate(userId: string, date: string): Promise<PlannedSessionForDate[]> {
    const days = await db
      .select({
        id: planDays.id,
        focus: planDays.focus,
        mainWorkout: planDays.mainWorkout,
        expectedDurationMin: planDays.expectedDurationMin,
        expectedRpe: planDays.expectedRpe,
        plannedTimeOfDayMin: planDays.plannedTimeOfDayMin,
        planName: trainingPlans.name,
      })
      .from(planDays)
      .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
      .where(
        and(
          eq(trainingPlans.userId, userId),
          eq(planDays.scheduledDate, date),
          eq(planDays.status, "planned"),
          planDayWithinPlanLifetime(),
          noAbsenceDeclaredForUserDate(db, userId, date),
        ),
      )
      .orderBy(sql`${planDays.plannedTimeOfDayMin} ASC NULLS LAST`, asc(planDays.id));
    return days.map((d) => ({
      planDayId: d.id,
      focus: d.focus,
      mainWorkout: d.mainWorkout,
      expectedDurationMin: d.expectedDurationMin ?? null,
      expectedRpe: d.expectedRpe ?? null,
      plannedTimeOfDayMin: d.plannedTimeOfDayMin ?? null,
      planName: d.planName ?? null,
    }));
  }

  /**
   * How many plan sessions were DUE in [from, to] — the denominator "Avg
   * Adherence" needs.
   *
   * That figure used to divide the sum of per-session `compliancePct` by the
   * number of sessions the athlete actually LOGGED, so skipping the plan
   * removed sessions from its own denominator and drove adherence toward 100%:
   * complete one session at 90% and skip the other four, and the athlete was
   * shown 90% (audit H10).
   *
   * Due means: finished, missed or skipped, plus days still marked `planned`
   * whose date has already passed (`dueThrough`). A planned day still in the
   * future is not yet due and must not count against the athlete. Days covered
   * by a declared absence are excluded entirely, matching the weekly email and
   * the timeline's "Not counted" badge — a week spent injured is not a week of
   * failures. So are missed days the athlete let go ({@link planDayLetGo}):
   * dropping a session on purpose is adjusting the plan, not falling short of it.
   *
   * Sessions from a retired plan's cutoff onward are excluded for the same
   * reason. This query joins plan_days to training_plans on the USER, so before
   * the lifecycle column existed an athlete who switched goals mid-block kept the
   * weeks they walked away from in their denominator forever — adherence fell for
   * training they had deliberately stopped doing. The stretch before the cutoff
   * still counts: they were genuinely training it.
   *
   * Rest days are never due ({@link sessionsOnly}): the plan stores them as
   * rows, but there is nothing on them to adhere to.
   */
  async getDueSessionCount(userId: string, from: string, to: string, dueThrough: string): Promise<number> {
    const rows = await db
      .select({
        focus: planDays.focus,
        mainWorkout: planDays.mainWorkout,
        count: sql<number>`cast(count(*) as int)`,
      })
      .from(planDays)
      .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
      .where(dueSession(userId, from, to, dueThrough))
      .groupBy(planDays.focus, planDays.mainWorkout);
    return countDays(sessionsOnly(rows));
  }

  /**
   * The logs on the sessions {@link getDueSessionCount} counts, whatever day
   * they were done on: adherence's other half. Picked by the log's own date,
   * tomorrow's session done today was done before it was due and hid a missed
   * one, and a session done the day after the window closed read as never done.
   */
  async getDueSessionLogs(
    userId: string,
    from: string,
    to: string,
    dueThrough: string,
  ): Promise<DueSessionLog[]> {
    const rows = await db
      .select({
        planDayId: planDays.id,
        focus: planDays.focus,
        mainWorkout: planDays.mainWorkout,
        compliancePct: workoutLogs.compliancePct,
      })
      .from(planDays)
      .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
      .innerJoin(
        workoutLogs,
        and(eq(workoutLogs.planDayId, planDays.id), eq(workoutLogs.userId, userId)),
      )
      .where(dueSession(userId, from, to, dueThrough));
    return sessionsOnly(rows).map(({ planDayId, compliancePct }) => ({ planDayId, compliancePct }));
  }

  /**
   * The weekly summary email's counts (its only caller — `processWeeklySummary`
   * reports the most recently COMPLETED week, which the excused split below
   * relies on: with every day of the week in the past, "held out of missed by a
   * declared absence" collapses to annotation coverage, no today needed).
   *
   * Every plan-day count applies the plan-lifetime guard, like the weekly
   * review's getPlanDaysByDateRange: a retired plan's days from its cutoff on
   * stay `planned` for good, and after a mid-week switch the email counted
   * them as still to do beside the new plan's sessions.
   * AI17 (CODEBASE_ANALYSIS_2026-10-03)
   *
   * And every one leaves out rest days, whatever their status, also like the
   * review ({@link sessionsOnly}): a week with all five sessions done was
   * emailed as "5 of 7 planned sessions" and "You missed 2 sessions".
   */
  async getWeeklyStats(userId: string, weekStart: string, weekEnd: string): Promise<{ completedCount: number; planCompletedCount: number; plannedCount: number; missedCount: number; skippedCount: number; excusedCount: number; letGoCount: number; totalDuration: number }> {
    const [logs] = await db
      .select({
        completedCount: sql<number>`cast(count(*) as int)`,
        totalDuration: sql<number>`cast(sum(${workoutLogs.duration}) as int)`,
      })
      .from(workoutLogs)
      .where(
        and(
          eq(workoutLogs.userId, userId),
          // The email says "you trained N times this week" — walks and yoga are
          // not what it means.
          eq(workoutLogs.countsAsTraining, true),
          sql`${workoutLogs.date} >= ${weekStart}`,
          sql`${workoutLogs.date} <= ${weekEnd}`
        )
      );

    const days = await db
      .select({
        status: planDays.status,
        focus: planDays.focus,
        mainWorkout: planDays.mainWorkout,
        count: sql<number>`cast(count(*) as int)`,
      })
      .from(planDays)
      .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
      .where(
        and(
          eq(trainingPlans.userId, userId),
          sql`${planDays.scheduledDate} >= ${weekStart}`,
          sql`${planDays.scheduledDate} <= ${weekEnd}`,
          planDayWithinPlanLifetime(),
        )
      )
      .groupBy(planDays.status, planDays.focus, planDays.mainWorkout);

    // Days a declared absence holds out of "missed" — the same rule as the
    // weekly review's counts and the timeline's "Not counted" badge. They can
    // sit under either status: `missed` when the sweep ran before the athlete
    // logged the annotation, `planned` when it ran after (the sweep skips
    // covered days). Grouped by status so each can be subtracted from the
    // bucket the raw counts put it in. "You missed 3 sessions this week" on
    // the Monday after an injury the athlete already logged is the exact
    // email this exists to prevent.
    const excusedRows = await db
      .select({
        status: planDays.status,
        focus: planDays.focus,
        mainWorkout: planDays.mainWorkout,
        count: sql<number>`cast(count(*) as int)`,
      })
      .from(planDays)
      .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
      .where(
        and(
          eq(trainingPlans.userId, userId),
          sql`${planDays.scheduledDate} >= ${weekStart}`,
          sql`${planDays.scheduledDate} <= ${weekEnd}`,
          inArray(planDays.status, ["planned", "missed"]),
          absenceDeclaredForPlanDay(db, userId),
          planDayWithinPlanLifetime(),
        ),
      )
      .groupBy(planDays.status, planDays.focus, planDays.mainWorkout);

    // Missed days the athlete let go: out of "missed" like an excused day, and
    // out of the completion rate. One inside a declared absence is already
    // excused above, and is not taken off a second time.
    const letGoRows = await db
      .select({
        focus: planDays.focus,
        mainWorkout: planDays.mainWorkout,
        count: sql<number>`cast(count(*) as int)`,
      })
      .from(planDays)
      .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
      .where(
        and(
          eq(trainingPlans.userId, userId),
          sql`${planDays.scheduledDate} >= ${weekStart}`,
          sql`${planDays.scheduledDate} <= ${weekEnd}`,
          planDayLetGo(),
          not(absenceDeclaredForPlanDay(db, userId)),
          planDayWithinPlanLifetime(),
        ),
      )
      .groupBy(planDays.focus, planDays.mainWorkout);

    const completedCount = logs?.completedCount || 0;
    const totalDuration = logs?.totalDuration || 0;
    const letGoCount = countDays(sessionsOnly(letGoRows));

    const sessions = sessionsOnly(days);
    const countWithStatus = (status: string) => countDays(sessions.filter((day) => day.status === status));
    let plannedCount = countWithStatus("planned");
    let missedCount = countWithStatus("missed");
    const skippedCount = countWithStatus("skipped");
    // Plan days the athlete actually completed. The group-by has always
    // returned this status and the loop once dropped it, which is why the
    // email had to reach into `workout_logs` for a numerator and ended up
    // dividing one table by another (audit H6).
    const planCompletedCount = countWithStatus("completed");

    let excusedCount = 0;
    for (const row of sessionsOnly(excusedRows)) {
      excusedCount += row.count;
      if (row.status === 'missed') {
        missedCount -= row.count;
      } else {
        plannedCount -= row.count;
      }
    }

    missedCount -= letGoCount;

    return { completedCount, planCompletedCount, plannedCount, missedCount, skippedCount, excusedCount, letGoCount, totalDuration };
  }
}
