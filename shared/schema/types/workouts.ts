import type { CoachCueParts } from "../../coachNotes";
import type { MafComplianceClass } from "../../maf";
import type { PlannedSessionEstimate } from "../../plannedSessionEstimate";
import type { Minutes } from "../../units";
import type {
  DeviceLinkSource,
  PlanDayPriority,
  PlanDayRecovery,
  PlanDaySkipReason,
  WorkoutStatus,
} from "../enums";
import { customExercises, exerciseLoadTags, exerciseSets, workoutLogs, workoutStructureBlocks } from "../tables";
import { createInsertSchema, z } from "../zod";
import type { CoachNoteInputs } from "./plans";
import { calendarDateSchema } from "./requests";

/**
 * Upper bound for the MINUTES-valued set fields (`time`, `plannedTime`,
 * `targetTime`) — 24 hours, which no single set exceeds.
 *
 * These carried `max(86_400)` — seconds in a day — copied from the genuinely
 * seconds-valued fields further down this file. In a minutes column that
 * permits a 60-day set, so the bound could never catch a seconds value written
 * into a minutes field, which is exactly the error that shipped (audit C7, H1).
 */
export const SET_TIME_MAX_MINUTES = 1_440;

/**
 * A set's duration in a request body: minutes, from 0 to a day, typed `Minutes`
 * so it can reach the branded `exercise_sets.time` / `planned_time` columns
 * without a cast (tech debt #50). The runtime schema is a plain bounded
 * `z.number()`, so validation and the OpenAPI document are unchanged.
 */
function setMinutesSchema(): z.ZodType<Minutes, number> {
  return minutesColumn(z.number().min(0).max(SET_TIME_MAX_MINUTES));
}

/**
 * Highest `setNumber` a set can carry, so also the most sets one exercise can
 * hold. The AI parser bounds its `sets` array with it, and its heuristic
 * fallback refuses to read a larger number as a set count: that count used to
 * be unbounded, and one set object was built per set (S1,
 * CODEBASE_ANALYSIS_2026-10-03).
 */
export const SET_NUMBER_MAX = 100;
// Workout log types and schemas
// Reject workout dates after tomorrow. A one-day grace window lets
// Strava/Garmin activities that straddle midnight in the user's timezone
// still land, while preventing users from logging genuinely future workouts
// (which otherwise skew Week-over-Week deltas and completion stats).
//
// This check knows no timezone, so it takes tomorrow wherever on Earth that is
// latest (UTC+14), and the workout use cases hold the date to the athlete's own
// tomorrow (assertWorkoutDateNotFuture in server/services/workoutUseCases.ts).
// It took UTC's tomorrow only, so "Move to tomorrow" on a logged workout failed
// for a UTC+N athlete until N o'clock local time. CL70
// (CODEBASE_ANALYSIS_2026-10-03)
//
// The day must be a real one first: Date.parse rolls "2026-02-30" into March,
// so it passed here and Postgres then refused it with a 500 (C50,
// CODEBASE_ANALYSIS_2026-10-03). The future check runs only on a real day, so
// a malformed date is named once, as a format error.
const FURTHEST_AHEAD_UTC_OFFSET_MS = 14 * 60 * 60 * 1000;
const workoutDateNotFuture = calendarDateSchema.refine(
  (d) => {
    // ⚡ Bolt Performance Optimization:
    // Use Date.parse() instead of new Date().getTime() to prevent intermediate object allocation
    // when calculating dates.
    const target = Date.parse(`${d}T00:00:00Z`);
    return target <= Date.now() + FURTHEST_AHEAD_UTC_OFFSET_MS + 24 * 60 * 60 * 1000;
  },
  { message: "Workout date cannot be in the future", when: ({ issues }) => issues.length === 0 },
);

// W12: cap free-text workout fields. Without a bound, a multi-MB blob passes
// Zod, lands in the DB, and later inflates AI token cost/latency when fed to the
// coach. Exported so the reparse route applies the same ceiling.
export const MAX_WORKOUT_TEXT_LEN = 50_000;

/**
 * D56 (CODEBASE_ANALYSIS_2026-10-03): ceilings for the workout-log metric
 * columns, which had none — a client bug that sent seconds as minutes stored a
 * 60-hour session and skewed weekly duration, hrTSS, cardio load and fuelling.
 * Deliberately generous: Strava/Garmin imports write these columns without
 * this schema, but a combine (which sums two logs' duration and calories) is
 * validated by it, so the caps sit well above any real recording. `duration`
 * is MINUTES (moving time); speeds are m/s; elevation is metres.
 */
export const WORKOUT_METRIC_MAX = {
  durationMinutes: 2_880, // 48 h: a 100-mile ultra, or two long logs combined
  calories: 50_000,
  elevationGainMeters: 50_000,
  speedMetersPerSecond: 200,
  avgWatts: 3_000,
  sufferScore: 10_000,
} as const;

/**
 * A minutes column's own `z.number()` schema, typed as `Minutes`.
 *
 * The column is typed `Minutes` in Drizzle (docs/adr-units.md, tech debt #50),
 * and drizzle-zod's types read a branded number as an object, so without this
 * the insert type would be nonsense. The runtime schema is returned untouched:
 * request validation and the OpenAPI document do not change.
 */
function minutesColumn(schema: z.ZodType): z.ZodType<Minutes, number> {
  return schema as unknown as z.ZodType<Minutes, number>;
}

export const insertWorkoutLogSchema = createInsertSchema(workoutLogs)
  .omit({
    id: true,
    userId: true,
    prescribedMainWorkout: true,
    prescribedAccessory: true,
    prescribedNotes: true,
    plannedSetCount: true,
    actualSetCount: true,
    matchedSetCount: true,
    addedSetCount: true,
    removedSetCount: true,
    compliancePct: true,
    // Device-link columns are written only by the Strava sync and the link
    // routes; a client must not be able to forge a link or a suggestion.
    deviceLinkSource: true,
    deviceLinkConfidence: true,
    deviceActivity: true,
    suggestedPlanDayId: true,
    suggestedWorkoutLogId: true,
    suggestedLinkConfidence: true,
    // D12 (CODEBASE_ANALYSIS_2026-10-03): only the auto link sets this, and
    // reopen and the parse candidates trust it to mean "holds none of the
    // prescription". A client that cleared it would get its day replaced
    // wholesale on reopen; one that set it would hide its own text from parsing.
    autoLinkRecordingOnly: true,
  })
  .extend({
    date: workoutDateNotFuture,
    rpe: z
      .number()
      .int()
      .min(1, "RPE must be at least 1")
      .max(10, "RPE must be at most 10")
      .optional()
      .nullable(),
    // Manual local start time as minutes-from-midnight (0–1439); device imports
    // set startedAt instead. Drives meal placement in the per-meal fuel targets.
    timeOfDayMin: z.number().int().min(0).max(1439).nullable().optional(),
    // Manual distance/HR entry. distanceMeters is canonical meters (matching
    // Strava/Garmin sync); HR bounds reject obvious typos while covering all
    // physiological values.
    distanceMeters: z
      .number()
      .min(0, "Distance must be at least 0")
      .max(1_000_000, "Distance is too large")
      .optional()
      .nullable(),
    avgHeartrate: z
      .number()
      .int()
      .min(20, "Average heart rate looks too low")
      .max(250, "Average heart rate looks too high")
      .optional()
      .nullable(),
    maxHeartrate: z
      .number()
      .int()
      .min(20, "Max heart rate looks too low")
      .max(250, "Max heart rate looks too high")
      .optional()
      .nullable(),
    // D56 — see WORKOUT_METRIC_MAX. Typed Minutes like the column it fills
    // (tech debt #50); the runtime schema is the plain bounded integer.
    duration: minutesColumn(
      z
        .number()
        .int()
        .min(0, "Duration must be at least 0")
        .max(WORKOUT_METRIC_MAX.durationMinutes, "Duration is too long (minutes)"),
    )
      .optional()
      .nullable(),
    calories: z
      .number()
      .int()
      .min(0, "Calories must be at least 0")
      .max(WORKOUT_METRIC_MAX.calories, "Calories are too high")
      .optional()
      .nullable(),
    elevationGain: z
      .number()
      .min(0, "Elevation gain must be at least 0")
      .max(WORKOUT_METRIC_MAX.elevationGainMeters, "Elevation gain is too large")
      .optional()
      .nullable(),
    avgSpeed: z
      .number()
      .min(0, "Speed must be at least 0")
      .max(WORKOUT_METRIC_MAX.speedMetersPerSecond, "Speed is too high")
      .optional()
      .nullable(),
    maxSpeed: z
      .number()
      .min(0, "Speed must be at least 0")
      .max(WORKOUT_METRIC_MAX.speedMetersPerSecond, "Speed is too high")
      .optional()
      .nullable(),
    avgWatts: z
      .number()
      .int()
      .min(0, "Power must be at least 0")
      .max(WORKOUT_METRIC_MAX.avgWatts, "Power is too high")
      .optional()
      .nullable(),
    sufferScore: z
      .number()
      .int()
      .min(0, "Suffer score must be at least 0")
      .max(WORKOUT_METRIC_MAX.sufferScore, "Suffer score is too high")
      .optional()
      .nullable(),
    // W12 — bound the free-text columns (focus/mainWorkout are NOT NULL;
    // accessory/notes are nullable, matching the table).
    focus: z.string().max(MAX_WORKOUT_TEXT_LEN),
    mainWorkout: z.string().max(MAX_WORKOUT_TEXT_LEN),
    accessory: z.string().max(MAX_WORKOUT_TEXT_LEN).nullable().optional(),
    notes: z.string().max(MAX_WORKOUT_TEXT_LEN).nullable().optional(),
  });

export const updateWorkoutLogSchema = insertWorkoutLogSchema.partial().extend({
  prescribedMainWorkout: z.string().max(MAX_WORKOUT_TEXT_LEN).optional().nullable(),
  prescribedAccessory: z.string().max(MAX_WORKOUT_TEXT_LEN).optional().nullable(),
  prescribedNotes: z.string().max(MAX_WORKOUT_TEXT_LEN).optional().nullable(),
});

/**
 * Device provenance is server-owned.
 *
 * `source`, `stravaActivityId`, `garminActivityId`, `healthConnectId` and
 * `startedAt` are written by the Strava/Garmin/Health Connect syncs and by the
 * device-link routes. Accepting them from a
 * client let a manually-logged workout present itself as a device import, which
 * is enough to satisfy the checks in `linkStandaloneDeviceLog`. Dedupe queries
 * are per-user so this was an integrity problem rather than a cross-tenant one,
 * but no legitimate client sets them.
 */
const DEVICE_PROVENANCE_FIELDS = {
  source: true,
  stravaActivityId: true,
  garminActivityId: true,
  healthConnectId: true,
  startedAt: true,
} as const;

/**
 * What a client may send when CREATING a workout.
 *
 * `planDayId` is allowed and is ownership-checked server-side by
 * `resolveActivePlanLinks`; null keeps the workout out of the plan, and left
 * out the server decides whether it was the day's planned session. `planId` is not: it is always derived from the
 * resolved day, or from the plan covering the workout's date, and
 * `applyResolvedPlanLinks` overwrites whatever arrived in the body. Omitting it
 * keeps the published contract honest about that.
 */
export const insertWorkoutLogRouteSchema = insertWorkoutLogSchema.omit({
  planId: true,
  ...DEVICE_PROVENANCE_FIELDS,
});

/**
 * One exercise row a structure save moves along with its step. Rows link to a
 * step by `blockId` + `stepNumber`, so when the athlete reorders or removes a
 * step the rows linked to it have to follow, in the same transaction that
 * saves the blocks: sent as separate set PATCHes, a partial failure left rows
 * on the new numbering beside blocks still stored with the old one, and a
 * sheet closed between the two dropped the blocks (CL15,
 * CODEBASE_ANALYSIS_2026-10-03).
 *
 * `fromBlockId` / `fromStepNumber` name the link the client saw. A row that no
 * longer has it was relinked by a newer write and is left alone, so replaying
 * a relink moves nothing twice. A null `blockId` / `stepNumber` unlinks the row
 * (its step was removed). `cycleNumber` and `intervalMinute` are kept unless
 * sent.
 */
export const structureSetRelinkSchema = z
  .object({
    setId: z.string().min(1).max(255),
    fromBlockId: z.string().min(1).max(255),
    fromStepNumber: z.number().int().min(1).max(10_000),
    blockId: z.string().min(1).max(255).nullable(),
    stepNumber: z.number().int().min(1).max(10_000).nullable(),
    intervalMinute: z.number().int().min(0).max(10_000).nullable().optional(),
    cycleNumber: z.number().int().min(1).max(10_000).nullable().optional(),
  })
  .strict()
  .refine((relink) => (relink.blockId === null) === (relink.stepNumber === null), {
    message: "blockId and stepNumber must both be set, or both be null to unlink the row.",
    path: ["stepNumber"],
  });

// A row per set on every step one save renumbers; the 100 kb body limit caps
// the request well before a save could carry many more.
export const MAX_STRUCTURE_SET_RELINKS = 500;

export const structureSetRelinksPayloadSchema = z
  .array(structureSetRelinkSchema)
  .max(MAX_STRUCTURE_SET_RELINKS)
  .refine((relinks) => new Set(relinks.map((relink) => relink.setId)).size === relinks.length, {
    message: "Each exercise set may be relinked once per save.",
  })
  .optional()
  .openapi({
    description:
      "Exercise rows that follow the steps this structureBlocks save renumbers, applied in the same transaction. A row that belongs to another workout or plan day fails the save and nothing is written; a row that no longer exists is skipped; a row no longer on fromBlockId/fromStepNumber is left alone. Send only with structureBlocks.",
  });

export type StructureSetRelink = z.infer<typeof structureSetRelinkSchema>;

/**
 * What a client may send when UPDATING a workout.
 *
 * Plan linkage is additionally omitted: this route scopes the row it writes by
 * userId but never validated the linkage *values*, so a caller could point their
 * own workout at another athlete's plan day — and the adherence recompute that
 * follows a set edit reads that day's prescribed sets with no owner check,
 * writing the counts back onto the caller's row. Linking has a dedicated,
 * ownership-checked route (`PATCH /api/v1/workouts/:id/plan-day`), which is the
 * only path the client uses.
 *
 * These two are the single source of truth for the client-facing write surface:
 * the route validators in `server/routes/workouts/shared.ts` and the published
 * OpenAPI contract in `shared/openapi.ts` both build on them, so the documented
 * contract cannot drift from what the server actually accepts.
 *
 * `relinks` rides with a `structureBlocks` save and is applied in its
 * transaction (CL15, see structureSetRelinkSchema).
 */
export const updateWorkoutLogRouteSchema = updateWorkoutLogSchema
  .omit({
    planDayId: true,
    planId: true,
    ...DEVICE_PROVENANCE_FIELDS,
  })
  .extend({ relinks: structureSetRelinksPayloadSchema });

export type InsertWorkoutLog = z.infer<typeof insertWorkoutLogSchema>;
export type UpdateWorkoutLog = z.infer<typeof updateWorkoutLogSchema>;
export type WorkoutLog = typeof workoutLogs.$inferSelect;

/**
 * The device-link columns the client can never set (omitted from the insert
 * and update schemas above). The Strava sync and the link/unlink routes write
 * them through this type, so a link stays something only the server creates.
 */
export type WorkoutLogDeviceLinkColumns = Pick<
  WorkoutLog,
  | "deviceLinkSource"
  | "deviceLinkConfidence"
  | "deviceActivity"
  | "suggestedPlanDayId"
  | "suggestedWorkoutLogId"
  | "suggestedLinkConfidence"
  | "autoLinkRecordingOnly"
>;
export type WorkoutStructureBlock = typeof workoutStructureBlocks.$inferSelect;
export type ExerciseLoadTag = typeof exerciseLoadTags.$inferSelect;

// Exercise set types and schemas
// drizzle-zod's types leave a refined column required (if nullable), though it
// is optional at runtime, so the refinement returns it optional itself.
export const insertExerciseSetSchema = createInsertSchema(exerciseSets, {
  time: (schema) => minutesColumn(schema).optional(),
  plannedTime: (schema) => minutesColumn(schema).optional(),
}).omit({
  id: true,
});

export type InsertExerciseSet = z.infer<typeof insertExerciseSetSchema>;
export type ExerciseSet = typeof exerciseSets.$inferSelect;

/** A day's notes as the timeline card shows them: the athlete's text, then each coach cue once (shared/coachNotes.ts). */
export type TimelineCoachNotes = {
  athleteText: string;
  cues: CoachCueParts[];
};

/**
 * How a completed session's average heart rate sat against the athlete's MAF
 * ceiling (`computeMafCompliance`), sent so a client doesn't score it itself.
 */
export type SessionMafCompliance = {
  compliancePct: number;
  classification: MafComplianceClass;
  nextAction: string;
  /** Average heart rate minus the ceiling (bpm); negative when under it. */
  avgOverBy: number;
};

/** What a timeline day is: a session, a rest day, or the athlete's race. */
export type TimelineDayKind = "session" | "rest" | "race";

/** The unit `avgCadence` is in: pedal revolutions for a ride, steps otherwise. */
export type CadenceUnit = "spm" | "rpm";

export type TimelineEntry = {
  id: string;
  date: string;
  type: "planned" | "logged";
  status: WorkoutStatus;
  /**
   * This planned day sits inside an absence the athlete declared on their
   * timeline (injury, illness, travel, rest). Derived per request from
   * `timeline_annotations`, never stored — deleting the annotation drops it.
   *
   * `status` is already held at `planned` for these days rather than `missed`,
   * so this exists to let the card say *why* a past date is not red instead of
   * showing a bare "Planned" on a day that has been and gone.
   */
  excused?: boolean;
  /**
   * Why a skipped day was skipped, when the athlete volunteered it. Threaded
   * from `plan_days.skip_reason` so the coach's context can tell an
   * ill/injured skip (a recovery signal to train around) from a schedule one.
   */
  skipReason?: PlanDaySkipReason | null;
  /**
   * How much this session matters to the plan: the athlete's own choice, or
   * the tier the server infers for a day they never marked. Present on every
   * entry that comes from a plan day (rest days aside); absent on unplanned
   * logs.
   */
  priority?: PlanDayPriority;
  /**
   * What the athlete decided after missing this session: folded or shortened
   * onto another day (the entry is then `planned` again), or let go (the entry
   * stays `missed`, and the timeline stops asking about it). Omitted when no
   * decision was made.
   */
  recovery?: PlanDayRecovery;
  /** The date a folded or shortened session was missed on. */
  missedOn?: string;
  /**
   * A missed session the timeline should ask about (fold / shorten / let go):
   * undecided, a real session rather than a rest day, the day as planned
   * rather than a race-week stand-in, before its plan was retired, and recent
   * enough that it can still move. Older misses just read as missed. Omitted
   * otherwise.
   */
  recoverable?: boolean;
  /**
   * A folded or shortened session whose move can still be taken back: upcoming
   * and not yet done, with the day it was missed on recent enough to decide
   * about again. Undoing it (`reopen`) returns it there, undecided, with its
   * whole prescription. Omitted otherwise.
   */
  recoveryUndoable?: boolean;
  /**
   * The session shown is set by the plan's race date — the race itself, the
   * shakeout the day before, or recovery after it — rather than the stored
   * plan day, so it can't be moved or given another tier. Omitted otherwise.
   */
  raceDerived?: boolean;
  focus: string;
  mainWorkout: string;
  accessory: string | null;
  notes: string | null;
  duration?: number | null;
  rpe?: number | null;
  // Athlete's expected duration/intensity for a PLANNED session, copied from its
  // plan day. Drives the pre-session fuelling target before the workout is logged.
  expectedDurationMin?: number | null;
  expectedRpe?: number | null;
  // Planned local start time (minutes-from-midnight); selects the morning/midday/
  // evening meal timing in the per-meal fuel targets.
  plannedTimeOfDayMin?: number | null;
  planDayId?: string | null;
  workoutLogId?: string | null;
  weekNumber?: number;
  /**
   * The weekday the entry sits on ("Tuesday"). Derived from `date` rather than
   * copied from the plan day's `dayName`, which names the plan slot the session
   * was written for: a session moved to Thursday is on Thursday.
   */
  dayName?: string;
  planName?: string | null;
  planId?: string | null;
  source?: "manual" | "strava" | "garmin";
  /**
   * The Strava activity on this logged entry, when any. Set on a standalone
   * Strava import AND on a manual log that a Strava recording enriched, so the
   * card keys its Strava badge and device stats off this rather than `source`.
   */
  stravaActivityId?: string | null;
  deviceLinkSource?: DeviceLinkSource | null;
  /** Whether this session counts toward training analytics (see the column
   *  note on `workout_logs.counts_as_training`). Optional on the entry type
   *  because plan-day rows have no log yet; absent reads as true. */
  countsAsTraining?: boolean;
  /** The provider's own activity name ("Morning Run"), from the link snapshot. */
  deviceActivityName?: string | null;
  /**
   * The recording's sport type ("Run", "Ride"), from the link snapshot or a
   * standalone import's focus. Decides the unit `avgCadence` is shown in
   * (`cadenceUnitFor`): pedal rpm for a ride, steps per minute otherwise.
   */
  deviceSportType?: string | null;
  /**
   * Seconds the recording's clock ran while the athlete was still, derived
   * from the link snapshot (`stoppedSecondsFor`).
   *
   * Carried as its own number rather than by shipping the snapshot: the entry
   * needs one figure, and the raw provider row is large and full of fields no
   * surface reads. Null when the recording cannot say — no snapshot, or a
   * non-GPS sport where the provider reports a single clock. Frequently 0.
   */
  stoppedSeconds?: number | null;
  // On a standalone device import: the plausible match the sync did not act on,
  // for the timeline to offer as a one-tap link.
  suggestedPlanDayId?: string | null;
  suggestedWorkoutLogId?: string | null;
  suggestedLinkConfidence?: number | null;
  aiSource?: "rag" | "legacy" | "review" | "load_governor" | "progression" | null;
  aiRationale?: string | null;
  aiNoteUpdatedAt?: string | Date | null;
  aiInputsUsed?: CoachNoteInputs | null;
  exerciseSets?: ExerciseSet[];
  structureBlocks?: StructureBlockInput[];
  /** Upcoming planned days only: the prescription's estimated duration and RPE (GET /api/v1/timeline). */
  sessionEstimate?: PlannedSessionEstimate;
  /** On entries with notes: `notes` split into the athlete's text and the coach's cues (GET /api/v1/timeline). */
  coachNotes?: TimelineCoachNotes;
  /**
   * The race (by the server's race-day marker), a rest day (a planned day the
   * plan words as rest, `isRestLikePlanDay`) or a session (GET /api/v1/timeline).
   */
  dayKind?: TimelineDayKind;
  /** With `avgCadence`: the unit it is in, from the recording's sport (GET /api/v1/timeline). */
  avgCadenceUnit?: CadenceUnit | null;
  /** A completed MAF-method run's heart rate against the ceiling (GET /api/v1/timeline). */
  mafCompliance?: SessionMafCompliance;
  calories?: number | null;
  distanceMeters?: number | null;
  elevationGain?: number | null;
  avgHeartrate?: number | null;
  maxHeartrate?: number | null;
  avgSpeed?: number | null;
  maxSpeed?: number | null;
  avgCadence?: number | null;
  avgWatts?: number | null;
  sufferScore?: number | null;
  plannedSetCount?: number | null;
  actualSetCount?: number | null;
  matchedSetCount?: number | null;
  addedSetCount?: number | null;
  removedSetCount?: number | null;
  compliancePct?: number | null;
};

// Custom exercise types and schemas
export const insertCustomExerciseSchema = createInsertSchema(customExercises)
  .omit({
    id: true,
    createdAt: true,
  })
  .extend({
    name: z
      .string()
      .trim()
      .min(1, "Name is required")
      .max(100, "Name must be 100 characters or less"),
    category: z.string().trim().max(50, "Category must be 50 characters or less").optional(),
  });

export type InsertCustomExercise = z.infer<typeof insertCustomExerciseSchema>;
export type CustomExercise = typeof customExercises.$inferSelect;

const setStructureMetadataFieldsOptional = {
  blockId: z.string().max(255).optional().nullable(),
  stepNumber: z.number().int().min(1).max(10_000).optional().nullable(),
  intervalMinute: z.number().int().min(0).max(10_000).optional().nullable(),
  cycleNumber: z.number().int().min(1).max(10_000).optional().nullable(),
  stepRole: z.string().max(50).optional().nullable(),
  groupId: z.string().max(255).optional().nullable(),
  intensity: z.record(z.string(), z.unknown()).optional().nullable(),
  load: z.record(z.string(), z.unknown()).optional().nullable(),
  repMode: z.enum(["total", "per_side"]).optional().nullable(),
  tempo: z.record(z.string(), z.unknown()).optional().nullable(),
  standards: z.record(z.string(), z.unknown()).optional().nullable(),
};

function hasExactlyOne(a: unknown, b: unknown): boolean {
  return (a == null) !== (b == null);
}

function withBlockStepPairing<T extends { blockId?: string | null; stepNumber?: number | null }>(
  schema: z.ZodType<T>,
) {
  return schema.refine((value) => !hasExactlyOne(value.blockId, value.stepNumber), {
    message: "blockId and stepNumber must be provided together (or both omitted).",
    path: ["stepNumber"],
  });
}

function withPatchBlockStepPresencePairing<T extends Record<string, unknown>>(
  schema: z.ZodType<T>,
) {
  return schema.refine(
    (value) => {
      const hasBlockId = Object.hasOwn(value, "blockId");
      const hasStepNumber = Object.hasOwn(value, "stepNumber");
      return hasBlockId === hasStepNumber;
    },
    {
      message: "PATCH updates must include both blockId and stepNumber together.",
      path: ["stepNumber"],
    },
  );
}

// Measured and planned per-set metric bounds shared by exerciseSetSchema and
// incomingExerciseSchema. A set with 0 reps is meaningless — there's no such
// thing as "I did a set of zero reps" — so reps is tightened to .min(1) (W19);
// weight/distance/time stay at .min(0) because 0 is semantically valid for
// them (bodyweight = 0 kg, etc.). plannedReps stays per-schema: the two
// schemas bound it differently.
//
// Reps, planned reps and set numbers are whole numbers because their columns
// are integers: Postgres refused 8.5 reps with an error that surfaced as a 500
// and rolled back the whole workout save (C50, CODEBASE_ANALYSIS_2026-10-03).
// Weight, distance and time are real columns and stay decimal.
const setMetricFields = {
  reps: z.number().int().min(1).max(10_000).optional().nullable(),
  weight: z.number().min(0).max(2_000).optional().nullable(),
  distance: z.number().min(0).max(1_000_000).optional().nullable(),
  time: setMinutesSchema().optional().nullable(),
};
const plannedSetMetricFields = {
  plannedWeight: z.number().min(0).max(2_000).optional().nullable(),
  plannedDistance: z.number().min(0).max(1_000_000).optional().nullable(),
  plannedTime: setMinutesSchema().optional().nullable(),
};

export const exerciseSetSchema = withBlockStepPairing(
  z
    .object({
      setNumber: z.number().int().min(1).max(SET_NUMBER_MAX).optional().nullable(),
      ...setMetricFields,
      // Planned (prescribed) values, captured at log creation. Optional so
      // ad-hoc logs without a prescription can simply omit them. plannedReps
      // tightened to match reps for consistency.
      plannedReps: z.number().int().min(1).max(10_000).optional().nullable(),
      ...plannedSetMetricFields,
      ...setStructureMetadataFieldsOptional,
      notes: z.string().max(1000).optional().nullable(),
    })
    .strip(),
);

export const incomingExerciseSchema = withBlockStepPairing(
  z
    .object({
      exerciseName: z.string().min(1).max(255),
      customLabel: z.string().max(255).optional().nullable(),
      category: z.string().max(50).optional().nullable(),
      numSets: z.number().min(1).max(50).optional().nullable(),
      ...setMetricFields,
      plannedReps: z.number().int().min(0).max(10_000).optional().nullable(),
      ...plannedSetMetricFields,
      ...setStructureMetadataFieldsOptional,
      confidence: z.number().min(0).max(100).optional().nullable(),
      notes: z.string().max(1000).optional().nullable(),
      sets: z.array(exerciseSetSchema).max(50).optional().nullable(),
    })
    .strip(),
);

export const exercisesPayloadSchema = z.array(incomingExerciseSchema).max(200);

export const sectionTypeSchema = z.enum([
  "warmup",
  "activation",
  "main",
  "accessory",
  "cooldown",
  "mobility",
]);
export const formatTypeSchema = z.enum([
  "steady",
  "emom",
  "amrap",
  "rounds",
  "interval",
  "for_time",
  "quality",
]);
export const structureStepTypeSchema = z.enum(["work", "rest", "transition"]);

const structureStepTargetsSchema = z
  .object({
    targetReps: z.number().int().min(0).max(10_000).optional().nullable(),
    targetTime: z.number().min(0).max(SET_TIME_MAX_MINUTES).optional().nullable(),
    targetDistance: z.number().min(0).max(1_000_000).optional().nullable(),
    targetWeight: z.number().min(0).max(2_000).optional().nullable(),
    reps: z.number().int().min(0).max(10_000).optional().nullable(),
    time: z.number().min(0).max(SET_TIME_MAX_MINUTES).optional().nullable(),
    distance: z.number().min(0).max(1_000_000).optional().nullable(),
    weight: z.number().min(0).max(2_000).optional().nullable(),
  })
  .passthrough()
  .optional()
  .nullable();
const structureStepSchema = z
  .object({
    stepNumber: z.number().int().min(1).max(10_000),
    minuteIndex: z.number().int().min(1).max(10_000).optional().nullable(),
    stepType: structureStepTypeSchema.default("work"),
    exerciseName: z.string().min(1).max(255).optional().nullable(),
    category: z.string().max(255).optional().nullable(),
    customLabel: z.string().max(255).optional().nullable(),
    stepRole: z.string().max(50).optional().nullable(),
    intensity: z.record(z.string(), z.unknown()).optional().nullable(),
    loadMode: z.string().max(50).optional().nullable(),
    unilateralMode: z.string().max(50).optional().nullable(),
    tempo: z.record(z.string(), z.unknown()).optional().nullable(),
    constraintTags: z.array(z.string().min(1).max(50)).max(20).optional().nullable(),
    groupId: z.string().max(255).optional().nullable(),
    groupMeta: z.record(z.string(), z.unknown()).optional().nullable(),
    targets: structureStepTargetsSchema,
  })
  .strip()
  .superRefine((step, ctx) => {
    if (step.stepType === "rest") {
      const hasExercise = step.exerciseName != null || step.customLabel != null;
      const t = step.targets ?? {};
      const hasTargets = [
        t.targetReps,
        t.targetTime,
        t.targetDistance,
        t.targetWeight,
        t.reps,
        t.time,
        t.distance,
        t.weight,
      ].some((v) => v != null);
      if (hasExercise || hasTargets) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Rest steps cannot include exercise or performance targets.",
        });
      }
    }
    if (step.stepType === "work" && !step.exerciseName?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Work steps require exerciseName.",
        path: ["exerciseName"],
      });
    }
  });

export const structureBlockScoreSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("emom"),
      completed: z.boolean(),
      completedMinutes: z.number().int().min(0).max(1_440).optional().nullable(),
      missedReps: z.number().int().min(0).max(10_000).optional().nullable(),
      notes: z.string().max(1000).optional().nullable(),
    })
    .strip(),
  z
    .object({
      type: z.literal("amrap"),
      rounds: z.number().int().min(0).max(10_000),
      reps: z.number().int().min(0).max(10_000).optional().nullable(),
      notes: z.string().max(1000).optional().nullable(),
    })
    .strip(),
  z
    .object({
      type: z.literal("rounds"),
      completedRounds: z.number().int().min(0).max(10_000),
      elapsedSeconds: z.number().int().min(0).max(86_400).optional().nullable(),
      notes: z.string().max(1000).optional().nullable(),
    })
    .strip(),
]);
export type StructureBlockScore = z.infer<typeof structureBlockScoreSchema>;

const structureBlockBaseSchema = z.object({
  id: z.string().max(255).optional(),
  sectionType: sectionTypeSchema,
  formatType: formatTypeSchema,
  durationMinutes: z.number().int().min(1).max(1_440).optional().nullable(),
  roundCount: z.number().int().min(1).max(10_000).optional().nullable(),
  timeCapMinutes: z.number().int().min(1).max(1_440).optional().nullable(),
  durationSeconds: z.number().int().min(0).max(86_400).optional().nullable(),
  rounds: z.number().int().min(1).max(10_000).optional().nullable(),
  workSeconds: z.number().int().min(0).max(86_400).optional().nullable(),
  restSeconds: z.number().int().min(0).max(86_400).optional().nullable(),
  workIntervalSec: z.number().int().min(0).max(86_400).optional().nullable(),
  restIntervalSec: z.number().int().min(0).max(86_400).optional().nullable(),
  instructions: z.string().max(2000).optional().nullable(),
  score: structureBlockScoreSchema.optional().nullable(),
  sequenceOrder: z.number().int().min(0).max(10_000).optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  steps: z.array(structureStepSchema).min(1).max(200),
});
type StructureBlockDraft = z.infer<typeof structureBlockBaseSchema>;
type StructureBlockValidator = (block: StructureBlockDraft, ctx: z.RefinementCtx) => void;

function validateEmomBlock(block: StructureBlockDraft, ctx: z.RefinementCtx): void {
  if (block.formatType !== "emom") return;
  if (!block.durationMinutes) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "EMOM blocks require durationMinutes.",
      path: ["durationMinutes"],
    });
  }
  if (block.steps.length < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "EMOM blocks require at least one step.",
      path: ["steps"],
    });
  }
  const minuteIndices = block.steps.map((s) => s.minuteIndex).filter((m): m is number => m != null);
  if (minuteIndices.length !== block.steps.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "EMOM steps require minuteIndex.",
      path: ["steps"],
    });
  }
  if (minuteIndices.length !== new Set(minuteIndices).size) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Duplicate minuteIndex values are not allowed in EMOM patterns.",
      path: ["steps"],
    });
  }
}

function validateAmrapBlock(block: StructureBlockDraft, ctx: z.RefinementCtx): void {
  if (block.formatType === "amrap" && block.roundCount != null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "AMRAP blocks cannot define fixed roundCount.",
      path: ["roundCount"],
    });
  }
  if (
    block.formatType === "amrap" &&
    !block.timeCapMinutes &&
    !block.durationSeconds &&
    !block.durationMinutes
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "AMRAP blocks require a time cap or duration.",
      path: ["timeCapMinutes"],
    });
  }
}

function validateRoundsBlock(block: StructureBlockDraft, ctx: z.RefinementCtx): void {
  if (block.formatType === "rounds" && block.roundCount == null && block.rounds == null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Rounds blocks require roundCount.",
      path: ["roundCount"],
    });
  }
}

function validateTimedBlock(block: StructureBlockDraft, ctx: z.RefinementCtx): void {
  if (block.formatType === "for_time" && !block.timeCapMinutes && !block.durationSeconds) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "for_time blocks must define timeCapMinutes.",
      path: ["timeCapMinutes"],
    });
  }
  if (block.roundCount != null && block.durationMinutes != null && block.formatType === "steady") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "steady blocks cannot define both roundCount and durationMinutes.",
    });
  }
  if (block.score && block.score.type !== block.formatType) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Block score type must match the block format.",
      path: ["score"],
    });
  }
}

/**
 * A block's step numbers are unique, and so are its minute indices: the steps
 * table has a unique index on each, so a duplicate failed the insert with a
 * 500 and rolled back the whole save (C50, CODEBASE_ANALYSIS_2026-10-03).
 * EMOM blocks name a duplicate minute index in validateEmomBlock.
 */
function validateUniqueSteps(block: StructureBlockDraft, ctx: z.RefinementCtx): void {
  const stepNumbers = new Set(block.steps.map((step) => step.stepNumber));
  if (stepNumbers.size !== block.steps.length) {
    ctx.addIssue({
      code: "custom",
      message: "Duplicate stepNumber values are not allowed within a block.",
      path: ["steps"],
    });
  }
  if (block.formatType === "emom") return;
  const minuteIndices = block.steps
    .map((step) => step.minuteIndex)
    .filter((minute): minute is number => minute != null);
  if (minuteIndices.length !== new Set(minuteIndices).size) {
    ctx.addIssue({
      code: "custom",
      message: "Duplicate minuteIndex values are not allowed within a block.",
      path: ["steps"],
    });
  }
}

const structureBlockValidators: StructureBlockValidator[] = [
  validateEmomBlock,
  validateAmrapBlock,
  validateRoundsBlock,
  validateTimedBlock,
  validateUniqueSteps,
];

export const structureBlockSchema = structureBlockBaseSchema.superRefine((block, ctx) => {
  for (const validate of structureBlockValidators) validate(block, ctx);
});

export const structureBlocksPayloadSchema = z.array(structureBlockSchema).max(100).optional();

/**
 * The full request bodies of POST and PATCH /api/v1/workouts: the client-facing
 * columns plus the exercises and structure-block payloads. The routes add only
 * a cross-field heart-rate check (server/routes/workouts/shared.ts), and the
 * OpenAPI document registers these same objects (shared/openapi.ts), so the
 * published contract is exactly what the server accepts. The document once
 * left structureBlocks out, so the generated app models could not send blocks.
 */
export const createWorkoutPayloadSchema = insertWorkoutLogRouteSchema.extend({
  planDayId: insertWorkoutLogRouteSchema.shape.planDayId.openapi({
    description:
      "The planned session this workout completes. Left out, the server matches the workout to the active plan's session on its date when it reads as that session; null keeps it out of the plan",
  }),
  // Optional here only: left out or blank, the server writes it from the
  // exercises (shared/workoutSummary.ts generateSummary), as the web did.
  mainWorkout: z.string().max(MAX_WORKOUT_TEXT_LEN).optional().openapi({
    description:
      'The workout as text. Left out or blank, the server writes a summary of `exercises` in the athlete\'s units, e.g. "Back Squat: 5x5, 100kg; Easy Run: 5000 m"',
  }),
  exercises: exercisesPayloadSchema.optional(),
  structureBlocks: structureBlocksPayloadSchema,
});
export const updateWorkoutPayloadSchema = updateWorkoutLogRouteSchema.extend({
  exercises: exercisesPayloadSchema.optional(),
  structureBlocks: structureBlocksPayloadSchema,
});

export type StructureBlockInput = z.infer<typeof structureBlockSchema>;

// Shared measurement fields used by both patch and add request bodies.
// Extracted to a single definition so the 9-line block doesn't duplicate.
//
// Planned fields are intentionally NOT exposed in the per-set request bodies:
// the prescription baseline is set once at log-materialisation time
// (server/storage/shared.ts#prescribedSetToLogRow) and must not be mutable
// via the per-set CRUD routes — otherwise any client could overwrite the
// prescription baseline after a log is created and corrupt downstream
// plan-vs-actual adherence reporting.
const measurableSetFields = {
  // Same .min(1) tightening as exerciseSetSchema.reps (W19) — a logged set
  // with 0 reps is meaningless. weight/distance/time stay at .min(0) because
  // 0 is semantically valid (bodyweight, unmeasured distance, etc.).
  reps: z.number().int().min(1).max(10_000).nullable().optional(),
  weight: z.number().min(0).max(2_000).nullable().optional(),
  distance: z.number().min(0).max(1_000_000).nullable().optional(),
  time: setMinutesSchema().nullable().optional(),
  ...setStructureMetadataFieldsOptional,
  notes: z.string().max(1000).nullable().optional(),
};

// The units the client composed this body's weight/distance numbers in: the
// preferences it displayed them under, which can be stale against the server's
// (a unit switch on another device). The server stamps the row with these
// instead of the preference it reads at write time, which stored a kg number
// under an lbs stamp in that case (D22, CODEBASE_ANALYSIS_2026-10-03). Optional
// per axis: a body without one (an older client) is read in the athlete's
// current preference, as before.
const composedUnitFields = {
  weightUnit: z.enum(["kg", "lbs"]).optional(),
  distanceUnit: z.enum(["km", "miles"]).optional(),
};

// Discriminated ownership for set-level routes and callers that may target
// either a logged workout or a planned day. Exported from shared schema so
// both server and client code narrow safely via `ownerType`.

export type ExerciseSetOwner =
  | {
      ownerType: "workout-log";
      workoutLogId: string;
      planDayId?: null;
    }
  | {
      ownerType: "plan-day";
      planDayId: string;
      workoutLogId?: null;
    };

// Request bodies for the set-level CRUD routes. Shared between the
// workout-log routes (server/routes/workouts.ts) and the plan-day routes
// (server/routes/plans.ts) so a single numeric-bounds contract covers
// both paths — one schema, one Sonar-visible definition.
const disallowLegacyEmomRowName = <T extends z.ZodType<{ exerciseName?: unknown }>>(schema: T) =>
  schema.refine(
    (value) => {
      const candidate = value.exerciseName;
      if (typeof candidate !== "string") return true;
      return candidate.trim().toLowerCase() !== "emom";
    },
    {
      message:
        "exerciseName 'emom' is not allowed for row payloads. Use structured interval blocks instead.",
      path: ["exerciseName"],
    },
  );

export const patchExerciseSetBodySchema = disallowLegacyEmomRowName(
  withPatchBlockStepPresencePairing(
    withBlockStepPairing(
      z.object({
        exerciseName: z.string().min(1).max(255).optional(),
        customLabel: z.string().max(255).nullable().optional(),
        category: z.string().max(50).optional(),
        setNumber: z.number().int().min(1).max(SET_NUMBER_MAX).optional(),
        ...measurableSetFields,
        ...composedUnitFields,
        sortOrder: z.number().int().nullable().optional(),
        // Optional optimistic-lock version (W18). When omitted, the update
        // is a blind UPDATE (last-write-wins, the historical behaviour).
        // When provided, storage compares against the stored version and
        // returns 409 if another writer bumped it in between.
        expectedVersion: z.number().int().min(1).optional(),
      }),
    ),
  ),
);
export type PatchExerciseSetBody = z.infer<typeof patchExerciseSetBodySchema>;

export const addExerciseSetBodySchema = disallowLegacyEmomRowName(
  withBlockStepPairing(
    z.object({
      exerciseName: z.string().min(1).max(255),
      customLabel: z.string().max(255).nullable().optional(),
      category: z.string().max(50),
      setNumber: z.number().int().min(1).max(SET_NUMBER_MAX).default(1),
      ...measurableSetFields,
      ...composedUnitFields,
      confidence: z.number().int().min(0).max(100).nullable().optional(),
    }),
  ),
);
export type AddExerciseSetBody = z.infer<typeof addExerciseSetBodySchema>;

// The whole order of one workout's or plan day's sets, saved in one request.
// A drag used to send one PATCH per moved set, so a long list could use up the
// set-write rate limit part way through and leave an exercise split between
// saved and unsaved rows. PF5 (CODEBASE_ANALYSIS_2026-10-03)
export const EXERCISE_SET_ORDER_MAX = 1000;
export const exerciseSetOrderBodySchema = z
  .object({
    setIds: z.array(z.string().min(1).max(255)).min(1).max(EXERCISE_SET_ORDER_MAX),
  })
  .refine((body) => new Set(body.setIds).size === body.setIds.length, {
    message: "setIds lists each set once.",
    path: ["setIds"],
  });
export type ExerciseSetOrderBody = z.infer<typeof exerciseSetOrderBodySchema>;

export interface ParsedExercise extends ParsedExerciseSetStructureMetadata {
  exerciseName: string;
  category: string;
  customLabel?: string;
  confidence?: number;
  missingFields?: string[];
  numSets?: number;
  reps?: number;
  weight?: number;
  distance?: number;
  time?: number;
  plannedReps?: number;
  plannedWeight?: number;
  plannedDistance?: number;
  plannedTime?: number;
  notes?: string;
  sets: Array<ParsedExerciseSet>;
}

interface ParsedExerciseSetStructureMetadata {
  blockId?: string;
  stepNumber?: number;
  intervalMinute?: number;
  cycleNumber?: number;
  stepRole?: string;
  groupId?: string;
  intensity?: Record<string, unknown>;
  load?: Record<string, unknown>;
  repMode?: "total" | "per_side";
  tempo?: Record<string, unknown>;
  standards?: Record<string, unknown>;
}

type ParsedExerciseSet = ParsedExerciseSetStructureMetadata & {
  setNumber: number;
  reps?: number;
  weight?: number;
  distance?: number;
  time?: number;
  plannedReps?: number;
  plannedWeight?: number;
  plannedDistance?: number;
  plannedTime?: number;
  notes?: string;
};

export interface PersonalRecordValue {
  value: number;
  date: string;
  workoutLogId: string;
}

export interface PersonalRecord {
  category: string;
  customLabel?: string | null;
  maxWeight?: PersonalRecordValue;
  maxDistance?: PersonalRecordValue;
  bestTime?: PersonalRecordValue;
  estimated1RM?: PersonalRecordValue;
}

export type PersonalRecordMetric = "maxWeight" | "maxDistance" | "bestTime" | "estimated1RM";

export interface PersonalRecordAchievement {
  exerciseKey: string;
  exerciseName: string;
  customLabel?: string | null;
  category: string;
  metric: PersonalRecordMetric;
  metricLabel: string;
  value: number;
  previousValue: number;
  date: string;
  workoutLogId: string;
}

