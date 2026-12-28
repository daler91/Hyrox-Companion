import {
  customExercises,
  type ExerciseSet,
  exerciseSets,
  type InsertWorkoutLog,
  type ParsedExercise,
  type PlanDay,
  planDays,
  type StructureBlockInput,
  type StructureSetRelink,
  type TrainingPlan,
  trainingPlans,
  type UpdateWorkoutLog,
  users,
  type WorkoutLog,
  type WorkoutLogDeviceLinkColumns,
  workoutLogs,
} from "@shared/schema";
import { and, asc, desc, eq } from "drizzle-orm";

import { db } from "../../db";
import { AppError, ErrorCode } from "../../errors";
import { logger } from "../../logger";
import { storage } from "../../storage";
import { COMPLETED_PLAN_DAY } from "../../storage/planDayStatus";
import { deriveRaceDayOverride } from "../../storage/raceDayView";
import { enqueueAutoCoach, enqueueAutoCoachInBackground } from "../autoCoachQueue";
import { loadUnitPreferences } from "../unitPreferences";
import { ADHERENCE_RESET, persistAdherenceSnapshot } from "./adherence";
import { expandExercisesToSetRows,extractAndDeduplicateCustomExercises } from "./setRows";
import {
  applyStructureSetRelinks,
  copyPrescribedSetsIntoLog,
  copyPrescribedStructureIntoLog,
  replaceWorkoutStructure,
  resolveStructureBlocksForPersist,
  structureReplacementOptions,
} from "./structure";
import type { CreateWorkoutResult, UpdateWorkoutResult, WorkoutTx } from "./types";
import { type OpenPlannedSession, plannedSessionFor, type UnplannedLog } from "./unplannedLogMatch";

/**
 * Whether a workout dated `date` falls within a plan's [startDate, endDate]
 * window. When either bound is missing the window is treated as unbounded (we
 * can't exclude) — though getPlanForDate only ever returns plans with both
 * dates set. Dates are ISO `YYYY-MM-DD`, so lexicographic comparison is correct.
 */
export function isDateWithinPlanWindow(
  date: string,
  startDate: string | null,
  endDate: string | null,
): boolean {
  if (!startDate || !endDate) return true;
  return date >= startDate && date <= endDate;
}

interface PlanLinks {
  readonly planId?: string | null;
  readonly planDayId?: string | null;
}

const NOT_IN_A_PLAN: PlanLinks = { planId: null, planDayId: null };

/**
 * The plan's sessions of `date` still waiting for a workout, as the timeline
 * shows them: on the race date, the race, whatever the plan had written there.
 */
async function openSessionsOn(
  date: string,
  plan: TrainingPlan,
  userId: string,
): Promise<OpenPlannedSession[]> {
  const days = (await storage.plans.listOpenPlanDaysForDates(userId, [date])).filter(
    (day) => day.planId === plan.id,
  );
  if (days.length === 0) return [];
  const override = deriveRaceDayOverride(date, plan.raceDate);
  if (override) return days.map((day) => ({ ...override, id: day.id, exercises: [] }));
  const setsByDay = await storage.workouts.getExerciseSetsByPlanDays(
    days.map((day) => day.id),
    userId,
  );
  return days.map((day) => ({ ...day, exercises: setsByDay.get(day.id) ?? [] }));
}

/**
 * The plan and plan day a new log belongs to. A day the athlete named is
 * theirs or nobody's. An explicit null is them saying the workout was none of
 * the plan's, and stays that way. A log that says nothing goes to the plan
 * covering its date, and to the day's session if it reads as that session
 * (plannedSessionFor), one the nightly sweep has marked missed included.
 */
async function resolveActivePlanLinks(
  workoutData: InsertWorkoutLog,
  userId: string,
  content: Pick<UnplannedLog, "exercises" | "structureBlocks">,
): Promise<PlanLinks> {
  const { date, planDayId } = workoutData;
  if (planDayId === null) return NOT_IN_A_PLAN;
  if (planDayId) {
    const planDay = await storage.plans.getPlanDay(planDayId, userId);
    return planDay ? { planId: planDay.planId, planDayId } : NOT_IN_A_PLAN;
  }

  if (!date) return {};

  const plan = await storage.plans.getPlanForDate(userId, date);
  if (!plan) return {};

  // getPlanForDate falls back to the nearest plan even when the date is outside
  // every plan's window, so only attribute when the workout actually falls within
  // this plan's range — otherwise the timeline would tag it with an unrelated plan.
  if (!isDateWithinPlanWindow(date, plan.startDate, plan.endDate)) {
    return {};
  }

  const session = plannedSessionFor(
    { ...workoutData, ...content },
    await openSessionsOn(date, plan, userId),
  );
  return { planId: plan.id, planDayId: session?.id };
}

/**
 * Overwrite the client-supplied plan linkage with what `resolveActivePlanLinks`
 * actually resolved and verified.
 *
 * Previously these were spread conditionally, so when the resolver returned
 * `{}` (no plan covers the workout's date) a `planId` sent in the request body
 * survived verbatim onto the row — an unvalidated cross-tenant FK and an
 * existence oracle via the FK error. `planDayId` was already rejected on a
 * failed ownership check; assigning both unconditionally makes the resolver the
 * single source of truth for linkage.
 */
function applyResolvedPlanLinks(
  workoutData: InsertWorkoutLog,
  planLinks: PlanLinks,
): InsertWorkoutLog {
  return {
    ...workoutData,
    planId: planLinks.planId ?? null,
    planDayId: planLinks.planDayId ?? null,
  };
}

// Insert a workout (+ optional exercise sets + plan-day completion + custom exercises)
// inside a caller-provided transaction. All writes are atomic with the caller's tx.
async function markPlanDayCompleted(
  tx: WorkoutTx,
  planDayId: string,
  userId: string,
): Promise<void> {
  await tx
    .update(planDays)
    .set(COMPLETED_PLAN_DAY)
    .from(trainingPlans)
    .where(
      and(
        eq(planDays.id, planDayId),
        eq(planDays.planId, trainingPlans.id),
        eq(trainingPlans.userId, userId),
      ),
    );
}

async function insertClientSuppliedExercises(
  tx: WorkoutTx,
  exercises: ParsedExercise[],
  workoutLogId: string,
  userId: string,
): Promise<ExerciseSet[]> {
  // The client sends what the athlete typed, in the athlete's own display unit
  // — this path does no conversion of its own and never did. The row builder
  // records which unit that was (audit L4). Read on the transaction's own
  // connection (D49, CODEBASE_ANALYSIS_2026-10-03).
  const rows = expandExercisesToSetRows(
    exercises,
    workoutLogId,
    await loadUnitPreferences(userId, tx),
  );
  const savedSets = await tx.insert(exerciseSets).values(rows).returning();

  const uniqueCustomExs = extractAndDeduplicateCustomExercises(exercises, userId);
  if (uniqueCustomExs.length > 0) {
    await tx.insert(customExercises).values(uniqueCustomExs).onConflictDoNothing();
  }
  return savedSets;
}

/**
 * The payload createWorkoutInTx accepts: what a client may send, plus the
 * server-only device-link columns the Strava reconciler and link routes set
 * when the log they create IS the recording of a plan day. Clients never
 * reach this type — the routes validate against insertWorkoutLogSchema, which
 * omits those columns.
 */
export type CreateWorkoutInTxPayload = InsertWorkoutLog & Partial<WorkoutLogDeviceLinkColumns>;

/** A plan day's own text, which a plain "Done" sends back as the new log's. */
type PlanDayText = Pick<PlanDay, "focus" | "mainWorkout" | "accessory" | "notes">;

/**
 * Lock the plan day a new log is for, and read its own text.
 *
 * It is the lock the Strava reconciler takes before it completes a day
 * (applyPlanDayLink), and it is taken before anything is written, so a
 * confirm and a reconcile of one day run one after the other and whichever
 * runs second finds the first one's log. Inserting first and locking only at
 * the status update let both write one. D48 (CODEBASE_ANALYSIS_2026-10-03)
 */
async function lockPlanDayForNewLog(
  tx: WorkoutTx,
  planDayId: string,
): Promise<PlanDayText | undefined> {
  const [day] = await tx
    .select({
      focus: planDays.focus,
      mainWorkout: planDays.mainWorkout,
      accessory: planDays.accessory,
      notes: planDays.notes,
    })
    .from(planDays)
    .where(eq(planDays.id, planDayId))
    .for("update");
  return day;
}

/**
 * The newest log already on a plan day, if any. Several are legal (the
 * plan-day picker offers days that already have one, labelled "(logged)"), so
 * the order is the one foldLinkedLogsBackOntoPlanDay reads them in.
 */
async function newestLogOnPlanDay(
  tx: WorkoutTx,
  planDayId: string,
  userId: string,
): Promise<WorkoutLog | undefined> {
  const [existing] = await tx
    .select()
    .from(workoutLogs)
    .where(and(eq(workoutLogs.planDayId, planDayId), eq(workoutLogs.userId, userId)))
    .orderBy(desc(workoutLogs.date), desc(workoutLogs.startedAt), desc(workoutLogs.id))
    .limit(1);
  return existing;
}

/** The fields a plain "Done" sends (useWorkoutActions): the day's own text, and its date. */
const CONFIRM_FIELDS: ReadonlySet<string> = new Set([
  "planId",
  "planDayId",
  "date",
  "focus",
  "mainWorkout",
  "accessory",
  "notes",
]);

/**
 * Whether a create is a plain "Done" of `day`: the day's own text and nothing
 * else, no rating, metric or recording.
 */
function isPlainConfirm(payload: CreateWorkoutInTxPayload, day: PlanDayText | undefined): boolean {
  if (!day) return false;
  const carriesNothingElse = Object.entries(payload).every(
    ([field, value]) => value == null || CONFIRM_FIELDS.has(field),
  );
  return (
    carriesNothingElse &&
    payload.focus === day.focus &&
    payload.mainWorkout === day.mainWorkout &&
    (payload.accessory ?? null) === (day.accessory ?? null) &&
    (payload.notes ?? null) === (day.notes ?? null)
  );
}

/**
 * Refuse a create for a plan day that already has a log, unless it is a plain
 * "Done" of the day (isPlainConfirm), which the caller answers with that log.
 *
 * Inserted, a "Done" offered by a stale timeline, or racing a Strava
 * reconcile, wrote a second log beside the reconcile's with a second copy of
 * the prescribed sets, counted twice in analytics and PRs. A plain "Done"
 * says the day is done, and it is. Anything else carries something of its own
 * (a rating or text, or a recording a manual link brings) that answering with
 * the existing log would drop, so it is refused and the transaction writes
 * nothing. D48 (CODEBASE_ANALYSIS_2026-10-03)
 */
function assertPlainConfirmOfLoggedDay(plainConfirm: boolean): void {
  if (plainConfirm) return;
  throw new AppError(
    ErrorCode.CONFLICT,
    "This session already has a logged workout. Refresh to see it, or add exercises to log another.",
    409,
  );
}

/**
 * Take the plan day's lock for a new log, and return the log already on the
 * day when this create should answer with it instead of inserting.
 *
 * Only a create with no exercises or structure of its own looks: it is the
 * one that copies the day's prescription in whole, so the one that doubled
 * it beside a log already there. A create carrying the athlete's own
 * exercises or structure is their account of the session, and is how a day
 * picked as "(logged)" in the plan-day picker takes a second log, so it
 * inserts as before. D48 (CODEBASE_ANALYSIS_2026-10-03)
 */
async function existingLogForPlainConfirm(
  tx: WorkoutTx,
  enrichedData: CreateWorkoutInTxPayload,
  exercises: ParsedExercise[] | undefined,
  structureBlocks: StructureBlockInput[] | undefined,
  userId: string,
): Promise<WorkoutLog | undefined> {
  const { planDayId } = enrichedData;
  if (!planDayId) return undefined;
  const day = await lockPlanDayForNewLog(tx, planDayId);
  if ((exercises?.length ?? 0) > 0 || hasBlocks(structureBlocks)) return undefined;
  const existing = await newestLogOnPlanDay(tx, planDayId, userId);
  if (!existing) return undefined;
  assertPlainConfirmOfLoggedDay(isPlainConfirm(enrichedData, day));
  await markPlanDayCompleted(tx, planDayId, userId);
  return existing;
}

function hasBlocks(structureBlocks: StructureBlockInput[] | undefined): boolean {
  return (structureBlocks?.length ?? 0) > 0;
}

function loadLogSets(tx: WorkoutTx, workoutLogId: string): Promise<ExerciseSet[]> {
  return tx
    .select()
    .from(exerciseSets)
    .where(eq(exerciseSets.workoutLogId, workoutLogId))
    .orderBy(asc(exerciseSets.sortOrder));
}

/**
 * Fill a new log on a plan day with the day's prescription, as performed: a
 * confirm that brings no exercises and no blocks of its own says the session
 * was done as written. One that brings blocks is the athlete's own account,
 * and copied in beside them, the prescription recorded planned squats as done
 * in a session that was an AMRAP, at 100% compliance.
 */
async function saveAsPrescribed(
  tx: WorkoutTx,
  log: WorkoutLog,
  planDayId: string,
  userId: string,
): Promise<CreateWorkoutResult> {
  const blockIdMap = await copyPrescribedStructureIntoLog(tx, planDayId, log.id);
  const copied = await copyPrescribedSetsIntoLog(
    tx,
    planDayId,
    log.id,
    blockIdMap,
    await loadUnitPreferences(userId, tx),
  );
  await persistAdherenceSnapshot(tx, log.id, planDayId, copied);
  return copied.length > 0 ? { ...log, exerciseSets: copied } : log;
}

// Exported for the device-link paths (deviceActivityLink.ts), which build a
// plan day's log from a Strava recording exactly the way a manual confirm does,
// except when the athlete typed the session on the recording: marked
// autoLinkRecordingOnly, the log then takes none of the prescription, and the
// link puts the athlete's own sets on it and derives the adherence from them.
export async function createWorkoutInTx(
  tx: WorkoutTx,
  enrichedData: CreateWorkoutInTxPayload,
  exercises: ParsedExercise[] | undefined,
  structureBlocks: StructureBlockInput[] | undefined,
  userId: string,
): Promise<CreateWorkoutResult> {
  const existing = await existingLogForPlainConfirm(
    tx,
    enrichedData,
    exercises,
    structureBlocks,
    userId,
  );
  if (existing) return existing;

  const [log] = await tx
    .insert(workoutLogs)
    .values({
      ...enrichedData,
      userId,
      prescribedMainWorkout: enrichedData.mainWorkout,
      prescribedAccessory: enrichedData.accessory ?? null,
      prescribedNotes: enrichedData.notes ?? null,
    })
    .returning();

  if (enrichedData.planDayId) {
    await markPlanDayCompleted(tx, enrichedData.planDayId, userId);
  }

  let savedSets: ExerciseSet[] = [];
  if (exercises && exercises.length > 0) {
    savedSets = await insertClientSuppliedExercises(tx, exercises, log.id, userId);
  } else if (enrichedData.planDayId && !enrichedData.autoLinkRecordingOnly && !hasBlocks(structureBlocks)) {
    // Nothing of the athlete's own: the session was done as prescribed, sets
    // and structure alike, so there are no blocks of theirs to save below.
    return await saveAsPrescribed(tx, log, enrichedData.planDayId, userId);
  }

  const resolvedStructure = resolveStructureBlocksForPersist({
    structureBlocks,
    exercises,
    workoutSource: enrichedData.source,
    workoutLogId: log.id,
  });
  logger.info({
    context: "workout-structure",
    event: "structure_blocks_persist_source",
    workoutLogId: log.id,
    source: resolvedStructure.source,
  }, "Persisting workout structure blocks using resolved source.");
  if (resolvedStructure.blocks !== undefined) {
    const derived = await replaceWorkoutStructure(tx, log.id, resolvedStructure.blocks, structureReplacementOptions(savedSets.length));
    // Blocks sent without rows become the rows: what the session was, for the
    // adherence below and for the caller.
    if (derived > 0) savedSets = await loadLogSets(tx, log.id);
  }
  if (enrichedData.planDayId && !enrichedData.autoLinkRecordingOnly) {
    await persistAdherenceSnapshot(tx, log.id, enrichedData.planDayId, savedSets);
  }

  if (savedSets.length > 0) return { ...log, exerciseSets: savedSets };
  return log;
}

/**
 * Atomically creates a workout and flips the user's isAutoCoaching flag when
 * AI coaching is enabled, then enqueues the auto-coach job post-commit.
 *
 * Rationale (CODEBASE_AUDIT.md §4): previously the workout insert, flag
 * update, and queue enqueue were sequential and non-atomic, so a failure
 * between steps could leave the flag or queue state inconsistent with the
 * workout that had already been committed. Wrapping the DB writes in a
 * single transaction guarantees the flag matches the committed workout.
 * The queue.send stays post-commit (pg-boss has its own transaction, but
 * mixing it with the app tx needs schema changes we're intentionally
 * avoiding here); on enqueue failure we reset the flag as before.
 */
export async function createWorkoutAndScheduleCoaching(
  workoutData: InsertWorkoutLog,
  exercises: ParsedExercise[] | undefined,
  userId: string,
  structureBlocks?: StructureBlockInput[],
): Promise<CreateWorkoutResult> {
  const planLinks = await resolveActivePlanLinks(workoutData, userId, { exercises, structureBlocks });
  const enrichedData = applyResolvedPlanLinks(workoutData, planLinks);

  const { workout, shouldCoach } = await db.transaction(async (tx) => {
    const created = await createWorkoutInTx(tx, enrichedData, exercises, structureBlocks, userId);

    const [user] = await tx
      .select({ aiCoachEnabled: users.aiCoachEnabled })
      .from(users)
      .where(eq(users.id, userId));

    const should = user?.aiCoachEnabled === true;
    if (should) {
      await tx
        .update(users)
        .set({ isAutoCoaching: true, updatedAt: new Date() })
        .where(eq(users.id, userId));
    }

    return { workout: created, shouldCoach: should };
  });

  if (shouldCoach) {
    // Post-commit enqueue, and the one auto-coach producer that can't be
    // fire-and-forget: this path pre-set isAutoCoaching inside the transaction,
    // so a failed enqueue has to clear it or the client polls forever for a
    // coaching result that will never arrive. The singleton key and debounce
    // window that coalesce rapid-fire creation (e.g. bulk CSV import) live in
    // services/autoCoachQueue (TECHNICAL_DEBT #23).
    const clearCoachingFlag = async () => {
      try {
        await storage.users.updateIsAutoCoaching(userId, false);
      } catch (resetErr) {
        // The reset failure is a DB error, not athlete data.
        // bearer:disable javascript_lang_logger_leak
        logger.error({ err: resetErr }, "Failed to reset isAutoCoaching flag after queue error");
      }
    };
    enqueueAutoCoach(userId, "workout-created").then(
      async (jobId) => {
        // A null id queued nothing for this call, and only a rejection used to
        // clear the flag, so the banner stayed up until the stale-flag sweep. With
        // the debounce, null means the next window already holds a pass, which
        // raises the flag again when it starts. AI12 (CODEBASE_ANALYSIS_2026-10-03)
        if (jobId === null) await clearCoachingFlag();
      },
      async (err) => {
        // Only the pg-boss rejection is logged — no payload, athlete data, or
        // secrets. Marker must stay bare and on the line directly above the call.
        // bearer:disable javascript_lang_logger_leak
        logger.error({ err }, "Failed to queue auto-coach job after workout creation");
        await clearCoachingFlag();
      },
    );
  }

  return workout;
}

/**
 * Write a PATCH's column values and return the row, or just read the row when
 * the PATCH carries none. drizzle's `.set()` throws "No values to set" when every
 * value is undefined, and the workout sheet's block builder sends a
 * structure-only PATCH, so every block edit there failed and rolled back.
 * CL14 (CODEBASE_ANALYSIS_2026-10-03)
 */
async function writeWorkoutLogColumns(
  tx: WorkoutTx,
  workoutId: string,
  userId: string,
  updateData: UpdateWorkoutLog,
): Promise<WorkoutLog | undefined> {
  const owned = and(eq(workoutLogs.id, workoutId), eq(workoutLogs.userId, userId));
  // A key sent as undefined writes nothing either (drizzle drops it before the check).
  const hasColumnValues = Object.values(updateData).some((value: unknown) => value !== undefined);
  if (!hasColumnValues) {
    // Locked like the UPDATE below locks it, so two block saves of one workout
    // run one after the other: overlapping, the second one's insert could
    // collide with the block ids the first was still committing
    // (U3, CL15, CODEBASE_ANALYSIS_2026-10-03).
    const [log] = await tx.select().from(workoutLogs).where(owned).for("update");
    return log;
  }
  const [log] = await tx.update(workoutLogs).set(updateData).where(owned).returning();
  return log;
}

/**
 * A workout PATCH body: column values, plus the row relinks a structure save
 * carries, which the route passes through in the same body.
 */
type WorkoutPatch = UpdateWorkoutLog & { readonly relinks?: StructureSetRelink[] };

/**
 * Relinks move rows to the steps a `structureBlocks` save renumbers, so they
 * mean nothing without one, and nothing when `exercises` replaces every row.
 */
function assertRelinksFitPatch(
  relinks: readonly StructureSetRelink[],
  exercises: ParsedExercise[] | undefined,
  structureBlocks: StructureBlockInput[] | undefined,
): void {
  if (relinks.length === 0) return;
  if (structureBlocks === undefined || exercises !== undefined) {
    throw new AppError(
      ErrorCode.VALIDATION_ERROR,
      "relinks are sent with structureBlocks, and not with exercises.",
      400,
    );
  }
}

export async function updateWorkout(
  workoutId: string,
  patch: WorkoutPatch,
  exercises: ParsedExercise[] | undefined,
  userId: string,
  structureBlocks?: StructureBlockInput[],
): Promise<UpdateWorkoutResult | null> {
  // The relinks are not a column: split them off before the columns are written.
  const { relinks = [], ...updateData } = patch;
  assertRelinksFitPatch(relinks, exercises, structureBlocks);
  if (exercises && Array.isArray(exercises)) {
    const result = await db.transaction(async (tx) => {
      const existing = await tx
        .select()
        .from(workoutLogs)
        .where(and(eq(workoutLogs.id, workoutId), eq(workoutLogs.userId, userId)));
      if (existing.length === 0) return null;

      const previousDate = existing[0].date;

      const log = await writeWorkoutLogColumns(tx, workoutId, userId, updateData);
      if (!log) return null;

      await tx.delete(exerciseSets).where(eq(exerciseSets.workoutLogId, log.id));

      if (exercises.length > 0) {
        const exerciseSetData = expandExercisesToSetRows(
          exercises,
          log.id,
          await loadUnitPreferences(userId, tx),
        );
        const savedSets = await tx.insert(exerciseSets).values(exerciseSetData).returning();

        const uniqueCustomExs = extractAndDeduplicateCustomExercises(exercises, userId);

        if (uniqueCustomExs.length > 0) {
          await tx.insert(customExercises).values(uniqueCustomExs).onConflictDoNothing();
        }

        if (structureBlocks !== undefined) {
          await replaceWorkoutStructure(tx, log.id, structureBlocks, structureReplacementOptions(savedSets.length));
        }
        return { log: { ...log, exerciseSets: savedSets } as UpdateWorkoutResult, previousDate };
      }
      if (structureBlocks !== undefined) {
        await replaceWorkoutStructure(tx, log.id, structureBlocks);
      }
      return { log, previousDate };
    });

    if (!result) return null;
    maybeEnqueueAutoCoachOnDateChange(userId, result.previousDate, updateData.date);
    return result.log;
  }

  const previous = await storage.workouts.getWorkoutLog(workoutId, userId);
  if (!previous) return null;
  const result = await db.transaction(async (tx) => {
    const log = await writeWorkoutLogColumns(tx, workoutId, userId, updateData);
    if (!log) return null;
    if (structureBlocks !== undefined) {
      // Rows follow their renumbered steps in the same transaction as the
      // blocks, so a failure leaves both as they were (CL15).
      await applyStructureSetRelinks(tx, { workoutLogId: log.id }, relinks);
      await replaceWorkoutStructure(tx, log.id, structureBlocks);
    }
    return log;
  });
  if (!result) return null;
  maybeEnqueueAutoCoachOnDateChange(userId, previous.date, updateData.date);
  return result;
}

// When the athlete moves a logged workout to a different day, its position in
// the recent-history window the coach reasons over shifts — rerun the coach so
// upcoming plan-day rationales stay consistent with what was actually done
// and when. Coalesced per-user with the same 60s singleton window used on
// workout create / plan-day reschedule so bursts of edits don't spam AI.
function maybeEnqueueAutoCoachOnDateChange(
  userId: string,
  previousDate: string | null | undefined,
  nextDate: string | null | undefined,
): void {
  if (nextDate === undefined) return;
  const prev = previousDate ?? null;
  const next = nextDate ?? null;
  if (prev === next) return;

  enqueueAutoCoachInBackground(userId, "workout-date-changed");
}

/**
 * Connect a logged workout to a specific plan day, or clear the link
 * (planDayId === null). Mirrors the plan-day side effects of
 * createWorkoutInTx without touching the workout's own exercise_sets — those
 * stay workout-owned (exercise_set_single_owner_check). All writes are atomic:
 *   - validates the workout belongs to the user (row-locked FOR UPDATE);
 *   - when linking: validates the target day's ownership, derives planId,
 *     re-points the FKs, recomputes the adherence snapshot against the day's
 *     prescription, and re-derives the day's status from the live log count;
 *   - when clearing: nulls the FKs + adherence columns;
 *   - in both cases, when the workout was previously linked to a DIFFERENT
 *     day, that old day's status is re-derived too (drops back to "planned"
 *     unless the user/cron explicitly marked it skipped/missed).
 *
 * Returns the freshly-read log, or null when the workout isn't found / owned.
 */
export async function assignWorkoutPlanDay(
  workoutId: string,
  planDayId: string | null,
  userId: string,
): Promise<WorkoutLog | null> {
  return await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(workoutLogs)
      .where(and(eq(workoutLogs.id, workoutId), eq(workoutLogs.userId, userId)))
      .for("update");
    if (!existing) return null;

    const previousPlanDayId = existing.planDayId;

    if (planDayId) {
      const planDay = await storage.plans.getPlanDay(planDayId, userId, tx);
      if (!planDay) {
        throw new AppError(ErrorCode.NOT_FOUND, "Plan day not found", 404);
      }
      await tx
        .update(workoutLogs)
        .set({ planId: planDay.planId, planDayId })
        .where(eq(workoutLogs.id, workoutId));

      const actualSets = await tx
        .select()
        .from(exerciseSets)
        .where(eq(exerciseSets.workoutLogId, workoutId));
      await persistAdherenceSnapshot(tx, workoutId, planDayId, actualSets);
      await storage.plans.syncPlanDayStatusFromWorkouts(planDayId, userId, tx);
    } else {
      await tx
        .update(workoutLogs)
        .set({ planId: null, planDayId: null, ...ADHERENCE_RESET })
        .where(eq(workoutLogs.id, workoutId));
    }

    if (previousPlanDayId && previousPlanDayId !== planDayId) {
      await storage.plans.syncPlanDayStatusFromWorkouts(previousPlanDayId, userId, tx);
    }

    // persistAdherenceSnapshot writes after the FK update, so re-read the row
    // to return the freshest columns to the client.
    const [fresh] = await tx.select().from(workoutLogs).where(eq(workoutLogs.id, workoutId));
    return fresh ?? null;
  });
}
