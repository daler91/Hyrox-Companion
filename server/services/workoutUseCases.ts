import { type exercisesPayloadSchema, type insertWorkoutLogSchema, lintWorkoutStructure, type ParsedExercise, type StructureBlockInput, type StructureSetRelink, type updateWorkoutLogSchema, type User } from "@shared/schema";
import { generateSummary } from "@shared/workoutSummary";
import type { z } from "zod";

import { isTextAiProviderConfigured } from "../ai/providers";
import { env } from "../env";
import { AppError, ErrorCode } from "../errors";
import { parseExercisesFromText } from "../gemini";
import { logger } from "../logger";
import { storage } from "../storage";
import { checkAiBudget } from "./aiUsageService";
import { invalidateAnalyticsCachesForUser } from "./analyticsRouteCache";
import { findInconsistentHeartRate } from "./heartRateConsistency";
import { findPersonalRecordAchievements } from "./personalRecordAchievements";
import { assertWorkoutDateNotFuture } from "./workoutDate";
import { assignWorkoutPlanDay, createWorkoutAndScheduleCoaching, updateWorkout } from "./workoutService";
import { refreshDerivedStateAfterLoggedSetChange } from "./workoutService/loggedSetChange";

type CreateWorkoutPayload = Omit<z.infer<typeof insertWorkoutLogSchema>, "mainWorkout"> & {
  /** Left out or blank, written from the exercises (see workoutText). */
  mainWorkout?: string;
  exercises?: z.infer<typeof exercisesPayloadSchema>;
  structureBlocks?: StructureBlockInput[];
};

type UserLoader = () => Promise<User | undefined>;

/**
 * One request's read of the athlete's row, made on first use and shared after.
 * Nothing on the create path writes the user row, so the shared value is the
 * row each step would have read on its own.
 */
function sharedUserLoader(userId: string): UserLoader {
  let pending: Promise<User | undefined> | undefined;
  return () => (pending ??= storage.users.getUser(userId));
}

/**
 * The workout's text: the athlete's own, or, when they wrote none, a summary
 * of its exercises in their units, as the web's composer wrote it
 * (generateSummary; docs/mobile-shared-logic.md, API field 11).
 */
async function workoutText(loadUser: UserLoader, mainWorkout: string | undefined, exercises: readonly ParsedExercise[] | undefined): Promise<string> {
  if (mainWorkout?.trim()) return mainWorkout;
  if (!exercises || exercises.length === 0) return mainWorkout ?? "";
  const user = await loadUser();
  return generateSummary(exercises, user?.weightUnit === "lbs" ? "lbs" : "kg", user?.distanceUnit || "km");
}
type UpdateWorkoutPayload = z.infer<typeof updateWorkoutLogSchema> & {
  exercises?: z.infer<typeof exercisesPayloadSchema>;
  structureBlocks?: StructureBlockInput[];
  /**
   * The rows a structureBlocks save moves with its renumbered steps. They stay
   * in `updateData`, and updateWorkout splits them off before the columns are
   * written (CL15, CODEBASE_ANALYSIS_2026-10-03).
   */
  relinks?: StructureSetRelink[];
};

/**
 * Whether createWorkout's legacy text parse may call the AI. POST /workouts is
 * not an AI route and carries no AI middleware, so this branch — reachable
 * while the structured-write gate is rolled back — checks consent, the budget
 * and the kill switch itself. When any says no, the workout is saved with its
 * text and no rows, as it is when no provider is configured — P15
 * (CODEBASE_ANALYSIS_2026-10-03).
 */
async function legacyParseAllowed(userId: string, aiCoachEnabled: boolean | null | undefined): Promise<boolean> {
  if (env.AI_FEATURES_ENABLED === "false" || aiCoachEnabled !== true) return false;
  try {
    return (await checkAiBudget(userId)).allowed;
  } catch (err) {
    // Don't spend what can't be confirmed; the workout still saves. The error
    // and an internal user id only, no workout text.
    // bearer:disable javascript_lang_logger_leak
    logger.warn({ err, context: "workout-structure", event: "legacy_parse_budget_check_failed", userId }, "AI budget check failed; saving the workout without the legacy parse.");
    return false;
  }
}

/**
 * createWorkout's legacy text parse, behind legacyParseAllowed. Returns
 * undefined when the parse isn't allowed, so the caller keeps the payload's
 * own exercises and the workout saves with its text and no rows.
 */
async function parseLegacyWorkoutText(userId: string, loadUser: UserLoader, textToParse: string): Promise<ParsedExercise[] | undefined> {
  const user = await loadUser();
  if (!(await legacyParseAllowed(userId, user?.aiCoachEnabled))) {
    // A static event and an internal user id only, no workout text.
    // bearer:disable javascript_lang_logger_leak
    logger.info({ context: "workout-structure", event: "legacy_only_parse_skipped_create", userId }, "Legacy parse not allowed (AI consent, budget or kill switch); saving the workout text without rows.");
    return undefined;
  }
  const structured = await parseExercisesFromText(
    textToParse,
    { weightUnit: user?.weightUnit || "kg", distanceUnit: user?.distanceUnit || "km" },
    undefined,
    userId,
  );
  if (structured.length === 0) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, "Text/voice/photo workout content must produce structured exercise sets.", 400);
  }
  return structured;
}

export async function createWorkout(input: {
  userId: string;
  payload: CreateWorkoutPayload;
}) {
  const { exercises, structureBlocks, ...workoutData } = input.payload;
  // ⚡ Bolt: the date check, the legacy parse, the summary text and the PR
  // check each read this same user row. They used to run their own
  // getUser, so a structured save with an empty text box made three
  // identical `users` SELECTs on the hottest write path. One lazy, shared
  // read cuts that to one, and none when no step needs the user.
  const loadUser = sharedUserLoader(input.userId);
  await assertWorkoutDateNotFuture(input.userId, workoutData.date, loadUser);
  let structured = exercises as ParsedExercise[] | undefined;
  const hasStructureBlocks = Array.isArray(structureBlocks);
  // Skip the legacy AI reparse when the workout is backed by a plan day:
  // createWorkoutInTx.copyPrescribedSetsIntoLog will seed the new log from the
  // plan day's already-persisted (possibly edited) exercise rows. Re-parsing
  // here would supply fresh rows that win over the copy path and overwrite
  // the athlete's pre-log edits. Only a day the athlete owns can be copied
  // from: any other planDayId is dropped on save, so it must not skip the
  // parse and leave a text-only log behind.
  const needsLegacyParse = (!structured || structured.length === 0) && !hasStructureBlocks && isTextAiProviderConfigured();
  if (needsLegacyParse && !(await storage.plans.ownsPlanDay(workoutData.planDayId, input.userId))) {
    logger.warn({ context: "workout-structure", event: "legacy_only_parse_fallback_create", userId: input.userId }, "Missing structure-editor payload on create; using legacy parse fallback.");
    const textToParse = [workoutData.mainWorkout, workoutData.accessory].filter(Boolean).join("\n").trim();
    if (textToParse) {
      structured = (await parseLegacyWorkoutText(input.userId, loadUser, textToParse)) ?? structured;
    }
  }

  const createLint = lintWorkoutStructure(structureBlocks, structured);
  if (createLint.schemaErrors.length > 0) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, createLint.schemaErrors[0]?.message ?? "Structured workout has schema errors.", 400);
  }

  const mainWorkout = await workoutText(loadUser, workoutData.mainWorkout, structured);
  const createdWorkout = await createWorkoutAndScheduleCoaching({ ...workoutData, mainWorkout }, structured, input.userId, structureBlocks);
  // D10 (CODEBASE_ANALYSIS_2026-10-03): every workout write drops the athlete's
  // cached analytics slices, or the refetch after the save is answered from the
  // pre-write cache for up to its TTL and reads as "my workout didn't save".
  invalidateAnalyticsCachesForUser(input.userId);
  if (!createdWorkout.exerciseSets || createdWorkout.exerciseSets.length === 0) return createdWorkout;

  let newPersonalRecords: ReturnType<typeof findPersonalRecordAchievements>;
  try {
    // ⚡ Bolt Optimization: this runs on every single "Log Workout" save, and
    // previously called getAllExerciseSetsWithDates — the full relational
    // projection, including four jsonb columns (intensity/load/tempo/standards)
    // plus notes/planned*/block columns — for a user's ENTIRE set history (up
    // to MAX_WORKOUT_LOGS_PER_QUERY = 5000 logs' worth of sets, i.e. tens of
    // thousands of rows for a long-tenured athlete), just to feed
    // findPersonalRecordAchievements, which only ever passes it through to
    // calculatePersonalRecords(SlimLoggedExerciseSet[]). The codebase already
    // built getExerciseSetsForPersonalRecords for exactly this shape (used by
    // the /personal-records route, weeklyReviewService, trainingSummaryService,
    // emailScheduler) — this call site was the one left on the fat query.
    // Switching cuts payload size, DB→JS deserialization, and memory on the
    // hottest write path proportionally to the user's history size.
    //
    // ⚡ Bolt: and only the history of the exercises just logged. A record is
    // judged per exercise, so the rest of the athlete's sets can't change the
    // answer, but every save waited for all of them to load.
    const exerciseNames = [...new Set(createdWorkout.exerciseSets.map((set) => set.exerciseName))];
    const [allSets, user] = await Promise.all([
      storage.analytics.getExerciseSetsForPersonalRecords(input.userId, undefined, undefined, { onlyTraining: true, exerciseNames }),
      loadUser(),
    ]);
    const priorSets = allSets.filter((set) => set.workoutLogId !== createdWorkout.id);
    newPersonalRecords = findPersonalRecordAchievements(priorSets, createdWorkout, {
      weightUnit: user?.weightUnit,
      distanceUnit: user?.distanceUnit,
    });
  } catch (err) {
    logger.warn(
      { err, userId: input.userId, workoutLogId: createdWorkout.id },
      "Failed to compute personal record achievements after workout create.",
    );
    return createdWorkout;
  }

  return newPersonalRecords.length > 0
    ? { ...createdWorkout, newPersonalRecords }
    : createdWorkout;
}

export async function updateWorkoutUseCase(input: {
  userId: string;
  workoutId: string;
  payload: UpdateWorkoutPayload;
}) {
  const { exercises, structureBlocks, ...updateData } = input.payload;
  const structured = exercises as ParsedExercise[] | undefined;
  // PATCHes that omit `exercises` / `structureBlocks` preserve existing rows.
  // The old legacy-parse fallback re-parsed mainWorkout via AI and replaced
  // them, silently destroying edits whenever a text-only field was patched.

  const updateLint = lintWorkoutStructure(structureBlocks, structured);
  if (updateLint.schemaErrors.length > 0) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, updateLint.schemaErrors[0]?.message ?? "Structured workout has schema errors.", 400);
  }
  await assertWorkoutDateNotFuture(input.userId, updateData.date);

  // The update route schema can only compare HR fields present in the same
  // PATCH body, so a one-sided change (e.g. only maxHeartrate) could otherwise
  // persist an impossible pair against the stored counterpart. Merge the patch
  // over the existing values and reject an inconsistent result.
  if ("avgHeartrate" in updateData || "maxHeartrate" in updateData) {
    const existing = await storage.workouts.getWorkoutLog(input.workoutId, input.userId);
    if (existing) {
      const heartRateError = findInconsistentHeartRate(updateData, existing);
      if (heartRateError) {
        throw new AppError(ErrorCode.VALIDATION_ERROR, heartRateError, 400);
      }
    }
  }

  const updated = await updateWorkout(input.workoutId, updateData, structured, input.userId, structureBlocks);
  // A PATCH with `exercises` replaces every logged set, so the adherence
  // snapshot and the coach note are re-derived as for any set edit (C32,
  // CODEBASE_ANALYSIS_2026-10-03). Before the cache drop, so the next read
  // sees the new columns.
  if (updated && Array.isArray(structured)) {
    await refreshDerivedStateAfterLoggedSetChange(input.workoutId, input.userId);
  }
  // D10: see createWorkout.
  if (updated) invalidateAnalyticsCachesForUser(input.userId);
  return updated;
}

export async function assignWorkoutPlanDayUseCase(input: {
  userId: string;
  workoutId: string;
  planDayId: string | null;
}) {
  const assigned = await assignWorkoutPlanDay(input.workoutId, input.planDayId, input.userId);
  // D10: the cached logs carry planDayId, so a re-link changes them too.
  if (assigned) invalidateAnalyticsCachesForUser(input.userId);
  return assigned;
}
