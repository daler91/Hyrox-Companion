import { randomUUID } from "node:crypto";

import {
  exerciseSets,
  type insertWorkoutLogRouteSchema,
  planDays,
  trainingPlans,
  users,
  workoutLogs,
  workoutStructureBlocks,
} from "@shared/schema";
import { and, asc, eq, getTableColumns, inArray, notExists, sql } from "drizzle-orm";
import type { z } from "zod";

import { db } from "../db";
import { AppError, ErrorCode } from "../errors";
import { captureWorkoutLogs } from "../storage/recycleBinCapture";
import { athletesOwnFirst, combinedMetrics } from "./combinedMetrics";
import { assertWorkoutDateNotFuture } from "./workoutDate";
import { persistAdherenceSnapshot } from "./workoutService/adherence";
import type { WorkoutTx } from "./workoutService/types";

/**
 * The client-facing create surface: no `planId` and no device provenance.
 * S9 (CODEBASE_ANALYSIS_2026-10-03): combine validated against the full insert
 * schema, so a caller could point `planId` at another athlete's plan or stamp
 * a manual log as a Strava import. `planId` is now derived from the kept,
 * ownership-checked plan day instead.
 */
export type CombineWorkoutPayload = z.infer<typeof insertWorkoutLogRouteSchema>;

export interface CombineWorkoutsInput {
  readonly userId: string;
  /** The merged workout that replaces the sources. */
  readonly newWorkout: CombineWorkoutPayload;
  /** The source workouts to delete once the merged one exists (1..10). */
  readonly deleteWorkoutIds: readonly string[];
  /** Plan days the sources were linked to that should read as skipped afterwards. */
  readonly skipPlanDayIds?: readonly string[];
  /**
   * The sources record one session twice (a typed log and its device import)
   * rather than being parts of one workout.
   */
  readonly sameSession?: boolean;
}

type SourceWorkout = typeof workoutLogs.$inferSelect & { timezone: string | null };

/** The caller's source logs in the order they were asked for, or a 404. */
async function loadSources(
  tx: WorkoutTx,
  userId: string,
  ids: readonly string[],
): Promise<SourceWorkout[]> {
  const rows = await tx
    .select({ ...getTableColumns(workoutLogs), timezone: users.userTimezone })
    .from(workoutLogs)
    .innerJoin(users, eq(workoutLogs.userId, users.id))
    .where(and(inArray(workoutLogs.id, [...ids]), eq(workoutLogs.userId, userId)));
  if (rows.length !== ids.length) {
    throw new AppError(ErrorCode.NOT_FOUND, "One or more source workouts not found", 404);
  }
  return rows.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}

/** The plan of the day the merged log keeps, once it is the caller's own. */
async function planOfKeptDay(tx: WorkoutTx, userId: string, planDayId: string): Promise<string> {
  const owned = await tx
    .select({ id: planDays.id, planId: planDays.planId })
    .from(planDays)
    .innerJoin(trainingPlans, eq(planDays.planId, trainingPlans.id))
    .where(and(eq(planDays.id, planDayId), eq(trainingPlans.userId, userId)))
    .limit(1);
  if (owned.length === 0) {
    throw new AppError(ErrorCode.NOT_FOUND, "Plan day not found", 404);
  }
  return owned[0].planId;
}

function assertPlanDaysAccountedFor(
  sources: readonly SourceWorkout[],
  accountedFor: ReadonlySet<string>,
): void {
  const stray = sources.find((src) => src.planDayId && !accountedFor.has(src.planDayId));
  if (!stray) return;
  throw new AppError(
    ErrorCode.VALIDATION_ERROR,
    `Cannot combine: source workout ${stray.id} is linked to plan day ${stray.planDayId}, which isn't the kept plan day or in skipPlanDayIds.`,
    400,
  );
}

/**
 * Move the sources' logged sets and structure onto the merged workout: all of
 * them for parts of one workout, and for one session recorded twice those of
 * a single source, the athlete's own log if it has any.
 *
 * It has to happen BEFORE the sources are deleted: both tables cascade on
 * delete, so without this step combining silently destroyed every structured
 * set the sources carried — the rows every PR, analytics and progression view
 * is built on, with no warning and a "Workouts combined!" toast. Ownership
 * stays workoutLog-side, so exercise_set_single_owner_check holds and this is
 * an in-place update rather than the lossy re-insert an owner-type change
 * would force: ids, unit stamps (L4), prescription snapshots and lock versions
 * all survive.
 *
 * Returns the sources whose sets or structure stayed with them.
 */
async function moveLoggedWork(
  tx: WorkoutTx,
  userId: string,
  mergedId: string,
  sources: readonly SourceWorkout[],
  sameSession: boolean,
): Promise<ReadonlySet<string>> {
  const sourceIds = sources.map((src) => src.id);
  const inSourceOrder = [asc(workoutLogs.date), asc(workoutLogs.startedAt), asc(workoutLogs.id)];
  const allSets = await tx
    .select({
      id: exerciseSets.id,
      exerciseName: exerciseSets.exerciseName,
      workoutLogId: workoutLogs.id,
    })
    .from(exerciseSets)
    .innerJoin(workoutLogs, eq(exerciseSets.workoutLogId, workoutLogs.id))
    .where(and(inArray(exerciseSets.workoutLogId, sourceIds), eq(workoutLogs.userId, userId)))
    .orderBy(...inSourceOrder, asc(exerciseSets.sortOrder), asc(exerciseSets.setNumber));
  const allBlocks = await tx
    .select({ id: workoutStructureBlocks.id, workoutLogId: workoutLogs.id })
    .from(workoutStructureBlocks)
    .innerJoin(workoutLogs, eq(workoutStructureBlocks.workoutLogId, workoutLogs.id))
    .where(
      and(inArray(workoutStructureBlocks.workoutLogId, sourceIds), eq(workoutLogs.userId, userId)),
    )
    .orderBy(...inSourceOrder, asc(workoutStructureBlocks.sortOrder));

  const withWork = new Set([...allSets, ...allBlocks].map((row) => row.workoutLogId));
  const kept = athletesOwnFirst(sources).find((src) => withWork.has(src.id))?.id;
  const moves = (row: { workoutLogId: string }) => !sameSession || row.workoutLogId === kept;
  const sets = allSets.filter(moves);
  const blocks = allBlocks.filter(moves);

  if (sets.length > 0) {
    // Renumber across the merged group: sortOrder drives every read path's
    // ordering, and setNumber is the per-exercise label the set editor
    // renders and sorts on, so two sources each holding "Squat" sets 1-3
    // must come out as 1-6 rather than two colliding 1-3 runs.
    const setNumberByExercise = new Map<string, number>();
    const renumbered = sets.map((s, index) => {
      const nextSetNumber = (setNumberByExercise.get(s.exerciseName) ?? 0) + 1;
      setNumberByExercise.set(s.exerciseName, nextSetNumber);
      return { id: s.id, sortOrder: index, setNumber: nextSetNumber };
    });

    // One batch update via CASE rather than a round trip per set (combine
    // accepts up to 10 sources, so this can be several hundred rows).
    const sortChunks = [sql`CASE ${exerciseSets.id} `];
    const numberChunks = [sql`CASE ${exerciseSets.id} `];
    for (const r of renumbered) {
      sortChunks.push(sql`WHEN ${r.id} THEN ${r.sortOrder}::integer `);
      numberChunks.push(sql`WHEN ${r.id} THEN ${r.setNumber}::integer `);
    }
    sortChunks.push(sql`END`);
    numberChunks.push(sql`END`);

    await tx
      .update(exerciseSets)
      .set({
        workoutLogId: mergedId,
        sortOrder: sql.join(sortChunks, sql``),
        setNumber: sql.join(numberChunks, sql``),
      })
      .where(inArray(exerciseSets.id, renumbered.map((r) => r.id)));
  }

  if (blocks.length > 0) {
    // The sets keep naming their block by id, so it only needs a new owner and
    // a place after the blocks before it.
    const order = sql.join(
      [
        sql`CASE ${workoutStructureBlocks.id} `,
        ...blocks.map((block, index) => sql`WHEN ${block.id} THEN ${index}::integer `),
        sql`END`,
      ],
      sql``,
    );
    await tx
      .update(workoutStructureBlocks)
      .set({ workoutLogId: mergedId, sortOrder: order, sequenceOrder: order })
      .where(
        inArray(
          workoutStructureBlocks.id,
          blocks.map((block) => block.id),
        ),
      );
  }

  return new Set([...withWork].filter((id) => !moves({ workoutLogId: id })));
}

/** Measure the merged log against the day it keeps, as its sources were. */
async function gradeAgainstPlan(
  tx: WorkoutTx,
  merged: typeof workoutLogs.$inferSelect,
): Promise<typeof workoutLogs.$inferSelect> {
  if (!merged.planDayId) return merged;
  const sets = await tx
    .select()
    .from(exerciseSets)
    .where(eq(exerciseSets.workoutLogId, merged.id))
    .orderBy(asc(exerciseSets.sortOrder));
  await persistAdherenceSnapshot(tx, merged.id, merged.planDayId, sets);
  const [graded] = await tx.select().from(workoutLogs).where(eq(workoutLogs.id, merged.id));
  return graded;
}

/**
 * Merge several logged workouts into one: insert the merged log, move the
 * sources' logged sets onto it, delete the sources, and mark any plan days
 * they were linked to (other than the one the merged log keeps) as skipped —
 * all in one transaction, all userId-scoped.
 *
 * What the caller doesn't send of the merged log's metrics comes from the
 * sources (combinedMetrics): added up for parts of one workout, taken once
 * for one session recorded twice. Before, only the duration and calories the
 * client had added up were kept, so a typed log combined with its own import
 * came out twice as long, without the import's distance or heart rate.
 *
 * Lived inline in the /workouts/combine route handler as the only
 * `db.transaction` in server/routes; its own comment recorded a fix that had
 * to be ported by hand from bulkDeleteWorkouts. A service module with a test
 * is where that logic belongs (A3).
 *
 * Refuses (400) to combine a source that is linked to a plan day the caller
 * neither keeps nor skips: silently deleting it would leave that day
 * "completed" with no workout behind it.
 *
 * Device-imported sources go through the recycle bin before the delete, so
 * the bin row carries their activity id and the next Strava/Garmin sync does
 * not re-import (and double-count) them. D39 (CODEBASE_ANALYSIS_2026-10-03)
 * So does a source of one session recorded twice whose sets were not the ones
 * kept: they are on nothing else.
 */
export async function combineWorkouts({
  userId,
  newWorkout,
  deleteWorkoutIds,
  skipPlanDayIds,
  sameSession = false,
}: CombineWorkoutsInput): Promise<typeof workoutLogs.$inferSelect> {
  // The same date rule as create and update: no later than the athlete's own
  // tomorrow (tech debt #46).
  await assertWorkoutDateNotFuture(userId, newWorkout.date);
  return await db.transaction(async (tx) => {
    const sources = await loadSources(tx, userId, deleteWorkoutIds);

    const keptPlanDayId = newWorkout.planDayId ?? null;
    const planId = keptPlanDayId ? await planOfKeptDay(tx, userId, keptPlanDayId) : null;

    const skipIds = (skipPlanDayIds ?? []).filter((id) => id !== keptPlanDayId);
    assertPlanDaysAccountedFor(sources, new Set(keptPlanDayId ? [...skipIds, keptPlanDayId] : skipIds));

    const [created] = await tx
      .insert(workoutLogs)
      .values({
        ...combinedMetrics(sources, { sameSession, timezone: sources[0]?.timezone }),
        ...newWorkout,
        planId,
        userId,
      })
      .returning();

    const leftBehind = await moveLoggedWork(tx, userId, created.id, sources, sameSession);

    // Captured after the re-parent above, so the bin snapshot holds the
    // source row (and its activity id) without the sets the merged log now
    // owns: restoring it cannot collide with them. D39
    const binnedIds = sources
      .filter(
        (src) =>
          src.stravaActivityId ||
          src.garminActivityId ||
          src.healthConnectId ||
          leftBehind.has(src.id),
      )
      .map((src) => src.id);
    if (binnedIds.length > 0) {
      await captureWorkoutLogs(tx, userId, binnedIds, { batchId: randomUUID() });
    }

    // One `inArray` delete rather than one round trip per source id, so the
    // row locks on workout_logs are held for as short a time as possible.
    // The sources' exercise_sets have already moved to `created` above, or
    // are in the recycle bin, so the cascade takes nothing of the athlete's.
    await tx
      .delete(workoutLogs)
      .where(and(inArray(workoutLogs.id, [...deleteWorkoutIds]), eq(workoutLogs.userId, userId)));

    if (skipIds.length) {
      const userPlanIds = tx
        .select({ id: trainingPlans.id })
        .from(trainingPlans)
        .where(eq(trainingPlans.userId, userId));
      await tx
        .update(planDays)
        .set({ status: "skipped" })
        .where(
          and(
            inArray(planDays.id, skipIds),
            inArray(planDays.planId, userPlanIds),
            // Another workout that day still completes it.
            notExists(
              tx
                .select({ one: sql`1` })
                .from(workoutLogs)
                .where(eq(workoutLogs.planDayId, planDays.id)),
            ),
          ),
        );
    }

    const wasGraded = sources.some((src) => src.plannedSetCount != null);
    return wasGraded ? await gradeAgainstPlan(tx, created) : created;
  });
}
