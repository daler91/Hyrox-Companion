import type {
  ExerciseSet,
  InsertWorkoutLog,
  ParsedExercise,
  PersonalRecordAchievement,
  StructureBlockInput,
  StructureBlockScore,
  StructureSetRelink,
  UpdateWorkoutLog,
  WorkoutLog,
} from "@shared/schema";

import { typedRequest } from "./client";
import type { ReparseResponse } from "./constants";
import { AI_REQUEST_OPTIONS, IMAGE_REPARSE_REQUEST_OPTIONS } from "./constants";
import type { ParseFromImagePayload } from "./exercises";
import { createExerciseSetMutationApi } from "./exerciseSetMutations";

export interface BatchReparseResponse {
  total: number;
  parsed: number;
  failed: number;
}

export interface BulkDeleteWorkoutsPayload {
  workoutLogIds?: string[];
  planDayIds?: string[];
}

export interface BulkDeleteWorkoutsResponse {
  success: boolean;
  deletedWorkoutLogIds: string[];
  deletedPlanDayIds: string[];
  deletedCount: number;
  /** Every deleted record went to the recycle bin under this id; restoring the batch undoes the whole delete. */
  batchId: string;
  recycleBinItemIds: string[];
}

/**
 * GET /api/v1/workouts/:id: the log with its sets and structure, plus the RPE
 * the recording's heart rate suggests. `suggestedRpe` is only ever offered in
 * the picker for the athlete to confirm; it is never the saved rating.
 */
export type WorkoutDetail = WorkoutLog & {
  exerciseSets?: ExerciseSet[];
  structureBlocks?: StructureBlockInput[];
  suggestedRpe?: number | null;
};

/** A single delete's response: the recycle-bin item that can undo it. */
export interface DeleteToRecycleBinResponse {
  success: boolean;
  recycleBinItemId: string;
}

/**
 * Response from POST /api/v1/workouts/:id/reparse. `saved` is false when
 * the server couldn't extract any exercises from the free text — callers
 * should fall back to the empty-state UX in that case.
 */
export interface WorkoutReferenceTextPayload {
  prescribedMainWorkout?: string | null;
  prescribedAccessory?: string | null;
  prescribedNotes?: string | null;
}

export type ReparseWorkoutTextPayload = Pick<
  WorkoutReferenceTextPayload,
  "prescribedMainWorkout" | "prescribedAccessory"
>;

export interface WorkoutHistoryStats {
  lastSameFocus: { date: string; focus: string } | null;
  prSetCount: number;
  blockAvgRpe: number | null;
}

interface CreateWorkoutOptions {
  idempotencyKey?: string;
}

type CreateWorkoutPayload = Omit<InsertWorkoutLog, "userId"> & {
  title?: string;
  exercises?: ParsedExercise[];
  structureBlocks?: StructureBlockInput[];
};

export type WorkoutCreateResponse = WorkoutLog & {
  exerciseSets?: ExerciseSet[];
  structureBlocks?: StructureBlockInput[];
  newPersonalRecords?: PersonalRecordAchievement[];
};

export const workouts = {
  // Server returns the bare WorkoutLog with `exerciseSets` embedded when
  // a `planDayId` is supplied (see workoutService.copyPrescribedSetsIntoLog).
  create: (data: CreateWorkoutPayload, options?: CreateWorkoutOptions) =>
    options?.idempotencyKey
      ? typedRequest<WorkoutCreateResponse>(
        "POST",
        "/api/v1/workouts",
        data,
        { headers: { "X-Idempotency-Key": options.idempotencyKey } },
      )
      : typedRequest<WorkoutCreateResponse>("POST", "/api/v1/workouts", data),

  /**
   * Fetch the most recent workout log with its exercise sets embedded so the
   * client can hydrate a "duplicate last" prefill in one round-trip.
   * Returns 404 when the user has no prior workouts yet.
   */
  latest: () =>
    typedRequest<WorkoutLog & { exerciseSets: ExerciseSet[]; structureBlocks?: StructureBlockInput[] }>("GET", "/api/v1/workouts/latest"),

  get: (id: string) => typedRequest<WorkoutDetail>("GET", `/api/v1/workouts/${id}`),

  // `relinks` rides with `structureBlocks`: the rows that follow the steps the
  // save renumbers, moved in its transaction (CL15, CODEBASE_ANALYSIS_2026-10-03).
  update: (
    id: string,
    data: UpdateWorkoutLog & {
      exercises?: ParsedExercise[];
      structureBlocks?: StructureBlockInput[];
      relinks?: StructureSetRelink[];
    },
  ) => typedRequest<WorkoutLog>("PATCH", `/api/v1/workouts/${id}`, data),

  // Device-activity links. A standalone Strava import can be merged by hand
  // into a plan day or a log the athlete wrote (POST), and a linked recording
  // can be split back out into its own row (DELETE). Both are the athlete's
  // call and outrank the sync's matcher, which never revisits a manual link.
  linkDeviceActivity: (id: string, target: { planDayId: string } | { workoutLogId: string }) =>
    typedRequest<WorkoutLog>("POST", `/api/v1/workouts/${id}/device-link`, target),

  unlinkDeviceActivity: (id: string) =>
    typedRequest<{ log: WorkoutLog | null; standalone: WorkoutLog }>("DELETE", `/api/v1/workouts/${id}/device-link`),

  // "Not this one": drop the match the sync suggested for a standalone import.
  dismissDeviceLinkSuggestion: (id: string) =>
    typedRequest<WorkoutLog>("DELETE", `/api/v1/workouts/${id}/device-link/suggestion`),

  // Connect a logged workout to a specific plan day, or clear the link
  // (planDayId === null). The server derives planId from the day and handles
  // plan-day completion + adherence side effects.
  assignPlanDay: (id: string, planDayId: string | null) =>
    typedRequest<WorkoutLog>("PATCH", `/api/v1/workouts/${id}/plan-day`, { planDayId }),

  updateBlockScore: (id: string, blockId: string, score: StructureBlockScore | null) =>
    typedRequest<{ structureBlocks: StructureBlockInput[] }>(
      "PATCH",
      `/api/v1/workouts/${id}/structure-blocks/${blockId}/score`,
      { score },
    ),

  delete: (id: string) => typedRequest<DeleteToRecycleBinResponse>("DELETE", `/api/v1/workouts/${id}`),

  bulkDelete: (data: BulkDeleteWorkoutsPayload) =>
    typedRequest<BulkDeleteWorkoutsResponse>("POST", "/api/v1/workouts/bulk-delete", data),

  combine: (data: {
    newWorkout: { date: string; focus: string; mainWorkout: string; planDayId?: string };
    deleteWorkoutIds: string[];
    skipPlanDayIds?: string[];
    /** The sources record one session twice, rather than being parts of one workout. */
    sameSession?: boolean;
  }) =>
    typedRequest<WorkoutLog>("POST", "/api/v1/workouts/combine", data),

  // An AI parse: waits out the server's AI budget, not the 15 s default
  // (CL26, CODEBASE_ANALYSIS_2026-10-03).
  reparse: (id: string, payload?: ReparseWorkoutTextPayload) =>
    typedRequest<ReparseResponse>("POST", `/api/v1/workouts/${id}/reparse`, payload, AI_REQUEST_OPTIONS),

  reparseFromImage: (id: string, payload: ParseFromImagePayload) =>
    typedRequest<ReparseResponse>(
      "POST",
      `/api/v1/workouts/${id}/reparse-from-image`,
      payload,
      IMAGE_REPARSE_REQUEST_OPTIONS,
    ),

  batchReparse: () => typedRequest<BatchReparseResponse>("POST", "/api/v1/workouts/batch-reparse"),

  // --- Set-level CRUD used by the structured exercises table in the v2
  // workout-detail dialog. Each cell edit fires an updateSet; +Add hits
  // addSet; row ⋮ → delete hits deleteSet.
  history: (id: string) => typedRequest<WorkoutHistoryStats>("GET", `/api/v1/workouts/${id}/history`),

  seedFromPlan: (id: string) =>
    typedRequest<{ seededCount: number }>("POST", `/api/v1/workouts/${id}/seed-from-plan`),

  ...createExerciseSetMutationApi((workoutId) => `/api/v1/workouts/${workoutId}`),
} as const;
