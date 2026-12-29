// isExcusedFromMissed lives in the shared leaf module so the weekly review's
// counts apply the identical rule — a day must never read "Not counted" here
// and "Missed" there.
import { type AbsenceRange, isDateExcused, isExcusedFromMissed } from "@shared/absence";
import { dayDiff, weekdayName } from "@shared/dateUtils";
import { RECOVERABLE_WITHIN_DAYS } from "@shared/missedRecovery";
import { RACE_DAY_FOCUS } from "@shared/raceDay";
import {
  type DeviceLinkSource,
  type ExerciseSet,
  exerciseSets,
  type PlanDay,
  type PlanDayPriority,
  type PlanDayRecovery,
  planDayRecoveryEnum,
  planDays,
  stoppedSecondsFor,
  timelineAnnotations,
  type TimelineEntry,
  trainingPlans,
  type WorkoutLog,
  workoutLogs,
  type WorkoutStatus,
} from "@shared/schema";
import { resolveSessionPriority } from "@shared/sessionPriority";
import {
  and,
  asc,
  between,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";

import { db } from "../db";
import { deviceSportTypeOf } from "../services/sessionDerivedFields";
import { planDaysPastRetirement, planDaysWithinLifetimes } from "./planRetirement";
import { deriveRaceDayOverride, type RaceDayOverride } from "./raceDayView";
import { resolveUserToday } from "./shared";
import {
  sortAndWindowTimelineEntries,
  type TimelinePageWindow,
  windowTimelinePage,
} from "./timelineWindow";
import type { WorkoutStorage } from "./workouts";

function mapWorkoutLogToTimelineFields(log: WorkoutLog) {
  const raw = log.deviceActivity?.raw;
  return {
    source: (log.source as "manual" | "strava") || "manual",
    // A Strava recording sits on a standalone import (source "strava") or on a
    // manual log it enriched; the card keys its Strava badge and device stats
    // off the activity id, not `source`, so both read the same.
    stravaActivityId: log.stravaActivityId,
    deviceLinkSource: (log.deviceLinkSource as DeviceLinkSource | null) ?? null,
    // So the card and the review sheet can show (and flip) the training flag
    // without a second fetch.
    countsAsTraining: log.countsAsTraining,
    deviceActivityName: raw?.name ?? null,
    // Names the unit avg_cadence is in (rpm for a ride, spm otherwise).
    deviceSportType: deviceSportTypeOf(log),
    // `duration` is moving time, so the stop it drops is worth showing next to
    // it — see the workout_logs.duration column note.
    stoppedSeconds: stoppedSecondsFor(log.deviceActivity),
    suggestedPlanDayId: log.suggestedPlanDayId,
    suggestedWorkoutLogId: log.suggestedWorkoutLogId,
    suggestedLinkConfidence: log.suggestedLinkConfidence,
    calories: log.calories,
    distanceMeters: log.distanceMeters,
    elevationGain: log.elevationGain,
    avgHeartrate: log.avgHeartrate,
    maxHeartrate: log.maxHeartrate,
    avgSpeed: log.avgSpeed,
    maxSpeed: log.maxSpeed,
    avgCadence: log.avgCadence,
    avgWatts: log.avgWatts,
    sufferScore: log.sufferScore,
    plannedSetCount: log.plannedSetCount,
    actualSetCount: log.actualSetCount,
    matchedSetCount: log.matchedSetCount,
    addedSetCount: log.addedSetCount,
    removedSetCount: log.removedSetCount,
    compliancePct: log.compliancePct,
  };
}

/**
 * `isExcused` — the day falls inside an absence the athlete declared. It
 * outranks both the stored `missed` and the past-date comparison, and it has to
 * outrank the stored one: an annotation is almost always written *after* the
 * fact, by which point the nightly sweep has already stamped `missed` across
 * the week. Suppressing only the fresh case would fix nothing for the athlete
 * who logs their injury on the way back from the physio.
 *
 * This is a read-time derivation, exactly like the race-day override — the
 * plan_day is never rewritten, so `missed → planned` stays forbidden as a WRITE
 * and deleting the annotation restores the old reading immediately.
 *
 * `completed` and `skipped` still win. If the athlete trained anyway that is
 * real, and an explicit skip is a decision they made themselves.
 */
function calculatePlanDayStatus(
  dayStatus: string | null,
  scheduledDate: string,
  today: string,
  isExcused: boolean,
): WorkoutStatus {
  if (dayStatus === "skipped") return "skipped";
  if (dayStatus === "completed") return "completed";
  if (isExcused) return "planned";
  if (dayStatus === "missed") return "missed";
  if (scheduledDate < today) return "missed";
  return "planned";
}

/**
 * The recovery decision worth showing for a day shown as `status`. A let-go
 * only means something while the day still reads `missed`, both as stored and
 * as shown: logged late, or held out of missed by a declared absence, there is
 * nothing left to have let go. A let-go left on a day stored as planned (logged,
 * then the log deleted) is not a decision about this miss either — the nightly
 * sweep clears it, and the timeline must not show it as let go until then.
 * A fold or shorten is where the session came from, so it rides along
 * whatever happens next — including being missed again on its new day.
 */
function visibleRecovery(
  day: Pick<PlanDay, "recovery" | "status">,
  status: WorkoutStatus,
): PlanDayRecovery | undefined {
  if (!(planDayRecoveryEnum as readonly (string | null)[]).includes(day.recovery)) return undefined;
  const recovery = day.recovery as PlanDayRecovery;
  if (recovery === "let_go" && (status !== "missed" || day.status !== "missed")) return undefined;
  return recovery;
}

/** Priority, recovery and where a moved session came from, for a plan day's entry. */
function planDayTierFields(
  day: PlanDay,
  status: WorkoutStatus,
  shown: { focus: string; mainWorkout: string; overridden: boolean },
): Pick<TimelineEntry, "priority" | "recovery" | "missedOn"> {
  // A race-day override replaces the session on screen, so the tier comes from
  // what is shown (the race is key, a shakeout optional, post-race recovery a
  // rest day) rather than from the day underneath it.
  const priority = resolveSessionPriority({
    priority: shown.overridden ? null : day.priority,
    focus: shown.focus,
    mainWorkout: shown.mainWorkout,
  });
  return {
    priority: priority ?? undefined,
    recovery: visibleRecovery(day, status),
    missedOn: day.missedOn ?? undefined,
  };
}

/**
 * Whether the card should ask what to do about a missed session: undecided, a
 * real session (not a rest day), the day as planned rather than a race-week
 * stand-in (the race itself included), before its plan was retired, and recent
 * enough that the recovery sheet (services/missedRecovery) can still move it.
 * Anything older simply reads as missed — nobody needs a prompt for every miss
 * in their history.
 */
function isRecoverableMiss(
  scheduledDate: string,
  today: string,
  status: WorkoutStatus,
  tier: Pick<TimelineEntry, "priority" | "recovery">,
  shown: { focus: string; overridden: boolean },
  retiredOn: string | null,
): boolean {
  return (
    status === "missed" &&
    tier.recovery !== "let_go" &&
    tier.priority !== undefined &&
    !shown.overridden &&
    shown.focus.trim().toLowerCase() !== RACE_DAY_FOCUS.toLowerCase() &&
    (retiredOn === null || scheduledDate < retiredOn) &&
    dayDiff(scheduledDate, today) <= RECOVERABLE_WITHIN_DAYS
  );
}

/**
 * Whether a folded or shortened session's move can be taken back: it is still
 * upcoming and undone, and the day it was missed on is recent enough that,
 * back there, the card would ask about it again (see isRecoverableMiss).
 */
function isUndoableMove(
  day: PlanDay,
  scheduledDate: string,
  today: string,
  status: WorkoutStatus,
  retiredOn: string | null,
): boolean {
  const undo = day.recoveryUndo;
  if (!undo || status !== "planned" || scheduledDate < today) return false;
  if (day.recovery !== "folded" && day.recovery !== "shortened") return false;
  return (
    (retiredOn === null || undo.scheduledDate < retiredOn) &&
    dayDiff(undo.scheduledDate, today) <= RECOVERABLE_WITHIN_DAYS
  );
}

function createLinkedWorkoutEntry(
  day: PlanDay,
  linkedLog: WorkoutLog,
  row: { planName: string; planId: string },
): TimelineEntry {
  return {
    id: `log-${linkedLog.id}`,
    date: linkedLog.date,
    type: "logged",
    status: "completed",
    focus: linkedLog.focus,
    mainWorkout: linkedLog.mainWorkout,
    accessory: linkedLog.accessory,
    notes: linkedLog.notes,
    duration: linkedLog.duration,
    rpe: linkedLog.rpe,
    planDayId: day.id,
    workoutLogId: linkedLog.id,
    ...planDayTierFields(day, "completed", {
      focus: day.focus,
      mainWorkout: day.mainWorkout,
      overridden: false,
    }),
    weekNumber: day.weekNumber,
    // The day it was done on, not the plan's slot for it (see TimelineEntry.dayName).
    dayName: weekdayName(linkedLog.date),
    planName: row.planName,
    planId: row.planId,
    aiSource: day.aiSource as TimelineEntry["aiSource"],
    aiRationale: day.aiRationale,
    aiNoteUpdatedAt: day.aiNoteUpdatedAt,
    aiInputsUsed: day.aiInputsUsed,
    ...mapWorkoutLogToTimelineFields(linkedLog),
  };
}

function createPlannedDayEntry(
  day: PlanDay,
  scheduledDate: string,
  row: { planName: string; planId: string; retiredOn: string | null },
  today: string,
  override: RaceDayOverride | null,
  isExcused: boolean,
): TimelineEntry {
  const status = calculatePlanDayStatus(day.status, scheduledDate, today, isExcused);
  const shown = {
    focus: override ? override.focus : day.focus,
    mainWorkout: override ? override.mainWorkout : day.mainWorkout,
    overridden: override !== null,
  };
  const tier = planDayTierFields(day, status, shown);
  return {
    id: `plan-${day.id}`,
    date: scheduledDate,
    type: "planned",
    status: status,
    // Carried separately from `status` so the card can say *why* this past day
    // is not red, instead of showing a bare "Planned" on a date that has been
    // and gone. Omitted rather than sent false so the field stays absent from
    // every ordinary day's payload.
    excused: isExcusedFromMissed(day.status, scheduledDate, today, isExcused) || undefined,
    // Only meaningful on skipped days; carried so the coach can distinguish an
    // ill/injured skip from a schedule one. Omitted when never set.
    skipReason: (day.skipReason as TimelineEntry["skipReason"]) ?? undefined,
    ...tier,
    recoverable:
      isRecoverableMiss(scheduledDate, today, status, tier, shown, row.retiredOn) || undefined,
    recoveryUndoable: isUndoableMove(day, scheduledDate, today, status, row.retiredOn) || undefined,
    raceDerived: shown.overridden || undefined,
    focus: shown.focus,
    mainWorkout: shown.mainWorkout,
    accessory: override ? override.accessory : day.accessory,
    notes: override ? override.notes : day.notes,
    planDayId: day.id,
    expectedDurationMin: day.expectedDurationMin,
    expectedRpe: day.expectedRpe,
    plannedTimeOfDayMin: day.plannedTimeOfDayMin,
    weekNumber: day.weekNumber,
    // The day it now sits on: a moved session is no longer on its plan slot.
    dayName: weekdayName(scheduledDate),
    planName: row.planName,
    planId: row.planId,
    aiSource: day.aiSource as TimelineEntry["aiSource"],
    // Coach notes describe the original workout; drop them on a derived race/shakeout/recovery day.
    aiRationale: override ? null : day.aiRationale,
    aiNoteUpdatedAt: override ? null : day.aiNoteUpdatedAt,
    aiInputsUsed: override ? null : day.aiInputsUsed,
  };
}

export interface UpcomingPlannedDay {
  planDayId: string;
  date: string;
  focus: string;
  mainWorkout: string;
  accessory: string | null;
  notes: string | null;
  aiSource: TimelineEntry["aiSource"];
  aiRationale: string | null;
  aiNoteUpdatedAt: Date | null;
  aiInputsUsed: PlanDay["aiInputsUsed"];
  /** Athlete-set expected duration/intensity for the session, when saved. */
  expectedDurationMin: number | null;
  expectedRpe: number | null;
  /** Key, supporting or optional; null for a rest day. */
  priority: PlanDayPriority | null;
  exerciseSets: ExerciseSet[];
  structureBlocks: TimelineEntry["structureBlocks"];
  /**
   * The text shown is set by the plan's race date (race, shakeout, recovery),
   * not stored on the day, so no writer may save it back. Omitted otherwise.
   * AI29 (CODEBASE_ANALYSIS_2026-10-03)
   */
  raceDerived?: boolean;
}

// Shape one upcoming planned-day row for the AI coach, applying a race-day
// override when present (which blanks the original workout's exercises/notes).
function toUpcomingPlannedDay(
  row: {
    id: string;
    focus: string | null;
    mainWorkout: string | null;
    accessory: string | null;
    notes: string | null;
    aiSource: string | null;
    aiRationale: string | null;
    aiNoteUpdatedAt: Date | null;
    aiInputsUsed: PlanDay["aiInputsUsed"];
    expectedDurationMin: number | null;
    expectedRpe: number | null;
    priority: string | null;
  },
  scheduledDate: string,
  override: RaceDayOverride | null,
  setsByPlanDayId: Map<string, ExerciseSet[]>,
  blocksByPlanDayId: Map<string, TimelineEntry["structureBlocks"]>,
): UpcomingPlannedDay {
  return {
    planDayId: row.id,
    date: scheduledDate,
    focus: override?.focus ?? row.focus ?? "",
    mainWorkout: override?.mainWorkout ?? row.mainWorkout ?? "",
    accessory: override ? override.accessory : row.accessory,
    notes: override ? override.notes : row.notes,
    aiSource: row.aiSource as TimelineEntry["aiSource"],
    aiRationale: override ? null : row.aiRationale,
    aiNoteUpdatedAt: override ? null : row.aiNoteUpdatedAt,
    aiInputsUsed: override ? null : row.aiInputsUsed,
    // Expected values describe the original prescription; a derived race/
    // shakeout day replaces it, so drop them alongside the exercises.
    expectedDurationMin: override ? null : row.expectedDurationMin,
    expectedRpe: override ? null : row.expectedRpe,
    priority: resolveSessionPriority({
      priority: override ? null : row.priority,
      focus: override?.focus ?? row.focus,
      mainWorkout: override?.mainWorkout ?? row.mainWorkout,
    }),
    exerciseSets: override ? [] : (setsByPlanDayId.get(row.id) ?? []),
    structureBlocks: override ? [] : (blocksByPlanDayId.get(row.id) ?? []),
  };
}

// A workout not linked to a scheduled plan day. It may still carry its own
// planId (e.g. logged inside a plan's window but on a date with no scheduled
// day), in which case we surface the plan name so the timeline tags it and the
// plan filter can scope it. planId is the source of truth — the day link is absent.
// A linked log that has no plan-day entry of its own (a second log on the same
// day, or its day past a retirement cutoff) is shown the same way — C16/C17
// (CODEBASE_ANALYSIS_2026-10-03).
function createStandaloneWorkoutEntry(
  log: WorkoutLog,
  planNameById: Map<string, string>,
): TimelineEntry {
  return {
    id: `log-${log.id}`,
    date: log.date,
    type: "logged",
    status: "completed",
    focus: log.focus,
    mainWorkout: log.mainWorkout,
    accessory: log.accessory,
    notes: log.notes,
    duration: log.duration,
    rpe: log.rpe,
    workoutLogId: log.id,
    planId: log.planId ?? null,
    planName: log.planId ? (planNameById.get(log.planId) ?? null) : null,
    ...mapWorkoutLogToTimelineFields(log),
  };
}

function addToGroup<T>(groups: Map<string, T[]>, key: string, item: T): void {
  const existing = groups.get(key);
  if (existing) {
    existing.push(item);
    return;
  }
  groups.set(key, [item]);
}

function collectExerciseSetOwnerIds(
  entries: TimelineEntry[],
  suppressedPlanDayIds: ReadonlySet<string>,
): {
  readonly workoutLogIds: string[];
  readonly planDayIds: string[];
} {
  const workoutLogIds = new Set<string>();
  const planDayIds = new Set<string>();

  for (const entry of entries) {
    if (entry.workoutLogId) {
      workoutLogIds.add(entry.workoutLogId);
      continue;
    }
    // Race/shakeout/recovery days are displayed without their underlying exercises.
    if (entry.planDayId && !suppressedPlanDayIds.has(entry.planDayId)) {
      planDayIds.add(entry.planDayId);
    }
  }

  return {
    workoutLogIds: Array.from(workoutLogIds),
    planDayIds: Array.from(planDayIds),
  };
}

function groupExerciseSetsByWorkoutLogId(sets: ExerciseSet[]): Map<string, ExerciseSet[]> {
  const setsByWorkoutId = new Map<string, ExerciseSet[]>();
  for (const set of sets) {
    if (set.workoutLogId) {
      addToGroup(setsByWorkoutId, set.workoutLogId, set);
    }
  }
  return setsByWorkoutId;
}

function groupWorkoutLogsByPlanDayId(logs: WorkoutLog[]): Map<string, WorkoutLog[]> {
  const logsByPlanDayId = new Map<string, WorkoutLog[]>();
  for (const log of logs) {
    if (log.planDayId) {
      addToGroup(logsByPlanDayId, log.planDayId, log);
    }
  }
  return logsByPlanDayId;
}

async function fetchPlanDayExerciseSets(planDayIds: string[]): Promise<Map<string, ExerciseSet[]>> {
  if (planDayIds.length === 0) return new Map();

  const prescribedSets = await db
    .select()
    .from(exerciseSets)
    .where(inArray(exerciseSets.planDayId, planDayIds))
    .orderBy(asc(exerciseSets.planDayId), asc(exerciseSets.sortOrder));

  const setsByPlanDayId = new Map<string, ExerciseSet[]>();
  for (const set of prescribedSets) {
    if (set.planDayId) {
      addToGroup(setsByPlanDayId, set.planDayId, set);
    }
  }
  return setsByPlanDayId;
}

function getTimelineEntryExerciseSets(
  entry: TimelineEntry,
  setsByWorkoutId: Map<string, ExerciseSet[]>,
  setsByPlanDayId: Map<string, ExerciseSet[]>,
): ExerciseSet[] | undefined {
  if (entry.workoutLogId) return setsByWorkoutId.get(entry.workoutLogId) || [];
  if (entry.planDayId) return setsByPlanDayId.get(entry.planDayId) || [];
  return undefined;
}

function hydrateTimelineExerciseSets(
  entries: TimelineEntry[],
  setsByWorkoutId: Map<string, ExerciseSet[]>,
  setsByPlanDayId: Map<string, ExerciseSet[]>,
): void {
  for (const entry of entries) {
    const sets = getTimelineEntryExerciseSets(entry, setsByWorkoutId, setsByPlanDayId);
    if (sets) {
      entry.exerciseSets = sets;
    }
  }
}

function hydrateTimelineStructureBlocks(
  entries: TimelineEntry[],
  blocksByWorkoutId: Map<string, TimelineEntry["structureBlocks"]>,
  blocksByPlanDayId: Map<string, TimelineEntry["structureBlocks"]>,
): void {
  for (const entry of entries) {
    if (entry.workoutLogId) {
      entry.structureBlocks = blocksByWorkoutId.get(entry.workoutLogId) ?? [];
    } else if (entry.planDayId) {
      entry.structureBlocks = blocksByPlanDayId.get(entry.planDayId) ?? [];
    }
  }
}

/**
 * A date a plan day's timeline entries sit on, in SQL. "shown" is its own
 * entry's: the newest linked log's date, as that log stands in for the day
 * (buildTimelineEntries), else the scheduled date. "earliest" is the oldest
 * linked log's, since the day's other logs show as entries of their own (C16).
 *
 * Paging bounded and ordered plan days by `scheduled_date` while their entries
 * are dated by the log, so a completed card whose log sits on another date
 * than its slot was skipped on every page or shown on two, under one React key
 * (C43, CODEBASE_ANALYSIS_2026-10-03).
 *
 * The workout_logs side is spelled with identifiers, not drizzle columns: the
 * relational query rewrites every column in its where/orderBy to the plan_days
 * alias, which would turn `workout_logs.date` into the plan day's.
 */
function planDayEntryDate(which: "shown" | "earliest", userId: string): SQL<string> {
  const log = sql.identifier("linked_log");
  const logColumn = (name: string) => sql`${log}.${sql.identifier(name)}`;
  const date = logColumn(workoutLogs.date.name);
  const picked = which === "shown" ? sql`max(${date})` : sql`min(${date})`;
  return sql<string>`coalesce(
    (select ${picked} from ${workoutLogs} as ${log}
      where ${logColumn(workoutLogs.planDayId.name)} = ${planDays.id}
        and ${logColumn(workoutLogs.userId.name)} = ${userId}),
    ${planDays.scheduledDate})`;
}

/**
 * The merged entries dated before `before`, each id once. A plan day read for
 * an older log of its own brings its newer stand-in entry with it, which
 * belongs to an earlier page (C43); the id check is a backstop so no merge can
 * hand the client one React key twice.
 */
function entriesBefore(entries: TimelineEntry[], before: string | undefined): TimelineEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if ((before !== undefined && entry.date >= before) || seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}

export class TimelineStorage {
  constructor(private readonly workoutStorage: WorkoutStorage) {}

  private async attachExerciseSets(
    entries: TimelineEntry[],
    suppressedPlanDayIds: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const { workoutLogIds, planDayIds } = collectExerciseSetOwnerIds(entries, suppressedPlanDayIds);

    if (workoutLogIds.length === 0 && planDayIds.length === 0) return;

    const [allSets, setsByPlanDayId, blocksByWorkoutId, blocksByPlanDayId] = await Promise.all([
      workoutLogIds.length > 0
        ? this.workoutStorage.getExerciseSetsByWorkoutLogs(workoutLogIds)
        : Promise.resolve([]),
      fetchPlanDayExerciseSets(planDayIds),
      this.workoutStorage.getWorkoutStructuresByWorkoutLogs(workoutLogIds),
      this.workoutStorage.getWorkoutStructuresByPlanDays(planDayIds),
    ]);

    hydrateTimelineExerciseSets(entries, groupExerciseSetsByWorkoutLogId(allSets), setsByPlanDayId);
    hydrateTimelineStructureBlocks(entries, blocksByWorkoutId, blocksByPlanDayId);
  }

  private async fetchScheduledDays(
    userId: string,
    planId?: string,
    sqlLimit?: number,
    before?: string,
  ) {
    // Two-step relational query. First, resolve the user's plan metadata
    // (cheap — a user has ≪10 plans). Then query planDays filtered by those
    // plan IDs using the relational API. This replaces the prior manual
    // `innerJoin(trainingPlans ON plan_days.plan_id)` and keeps all filtering
    // and pagination in SQL, unlike a post-fetch user filter which would
    // break `sqlLimit` semantics.
    const userPlans = await db.query.trainingPlans.findMany({
      where: eq(trainingPlans.userId, userId),
      columns: { id: true, name: true, raceDate: true, retiredOn: true },
    });
    // W7: build the plan-name map once and return it so getTimeline can reuse it
    // for standalone-workout plan names instead of issuing a second identical
    // trainingPlans query (the old fetchUserPlanNameMap).
    const planNameById = new Map<string, string>();
    for (const p of userPlans) planNameById.set(p.id, p.name);
    if (userPlans.length === 0)
      return { scheduledDays: [], planNameById, retiredDayScope: undefined };

    const planIds = userPlans.map((p) => p.id);
    if (planIds.length === 0)
      return { scheduledDays: [], planNameById, retiredDayScope: undefined };
    const raceDateById = new Map<string, string | null>();
    for (const p of userPlans) raceDateById.set(p.id, p.raceDate);
    const retiredOnById = new Map<string, string | null>();
    for (const p of userPlans) retiredOnById.set(p.id, p.retiredOn);

    // Asking for ONE plan shows all of it, retired or not — that is the athlete
    // inspecting their own history, and hiding half of it would be a lie. The
    // "All plans" view instead drops each retired plan's days from its cutoff
    // onward: without this, superseding leaves the abandoned block's sessions
    // interleaved with the new one's on the very same days, which is the most
    // visible symptom of the whole bug.
    const isSinglePlanView = planId != null && planIds.includes(planId);
    const planScope = isSinglePlanView
      ? inArray(planDays.planId, [planId])
      : planDaysWithinLifetimes(userPlans);
    if (!planScope) return { scheduledDays: [], planNameById, retiredDayScope: undefined };
    // The days that scope just dropped. A log linked to one has no plan-day
    // entry here, so the standalone read shows it instead — C17
    // (CODEBASE_ANALYSIS_2026-10-03). A single plan keeps every day in scope.
    const retiredDayScope = isSinglePlanView ? undefined : planDaysPastRetirement(userPlans);

    // Bounded and ordered by the date each day's entries are shown on, not its
    // slot (C43): a page takes every day with an entry before `before`, and the
    // merge drops the entries that are not (loadMergedEntries).
    const days = await db.query.planDays.findMany({
      where: and(
        planScope,
        isNotNull(planDays.scheduledDate),
        ...(before === undefined ? [] : [lt(planDayEntryDate("earliest", userId), before)]),
      ),
      orderBy: desc(planDayEntryDate("shown", userId)),
      ...(sqlLimit === undefined ? {} : { limit: sqlLimit }),
    });

    const scheduledDays = days.map((day) => ({
      planDay: day,
      planName: planNameById.get(day.planId)!,
      planId: day.planId,
      raceDate: raceDateById.get(day.planId) ?? null,
      retiredOn: retiredOnById.get(day.planId) ?? null,
    }));
    return { scheduledDays, planNameById, retiredDayScope };
  }

  /**
   * The athlete's declared absences — just the two date columns, since that is
   * all the status derivation needs. Unbounded by date on purpose: an athlete
   * accumulates a handful of these a year, so a range predicate would cost more
   * in query planning than it saves in rows, and the timeline's own window can
   * reach arbitrarily far back.
   */
  private async fetchAbsences(userId: string): Promise<AbsenceRange[]> {
    return await db
      .select({
        startDate: timelineAnnotations.startDate,
        endDate: timelineAnnotations.endDate,
      })
      .from(timelineAnnotations)
      .where(eq(timelineAnnotations.userId, userId));
  }

  private computeSqlOverFetch(limit?: number, offset?: number): number | undefined {
    // Keep pagination pressure in SQL first; in-memory slicing only finalizes
    // the merged multi-source ordering. The 3x is correctness headroom for the
    // multi-source merge — deliberately NOT reduced in the hydration-reorder
    // change (hydration now happens after windowing, so over-fetch cost is
    // limited to the slim base rows).
    if (limit === undefined) return undefined;
    return (offset || 0) + limit * 3;
  }

  private sortAndWindowEntries(
    entries: TimelineEntry[],
    limit?: number,
    offset?: number,
  ): TimelineEntry[] {
    return sortAndWindowTimelineEntries(entries, limit, offset);
  }

  private async fetchStandaloneWorkouts(
    userId: string,
    planId?: string,
    sqlLimit?: number,
    before?: string,
    retiredDayScope?: SQL,
  ): Promise<WorkoutLog[]> {
    // A log linked to a day past its plan's retirement cutoff gets no plan-day
    // entry in the "All plans" view. Retirement must never hide a session the
    // athlete actually did, so it is read here with the unlinked logs — C17
    // (CODEBASE_ANALYSIS_2026-10-03).
    const unrenderedLink = retiredDayScope
      ? (or(
          isNull(workoutLogs.planDayId),
          inArray(
            workoutLogs.planDayId,
            db.select({ id: planDays.id }).from(planDays).where(retiredDayScope),
          ),
        ) as SQL)
      : isNull(workoutLogs.planDayId);
    const conditions = [eq(workoutLogs.userId, userId), unrenderedLink];
    if (before !== undefined) conditions.push(lt(workoutLogs.date, before));

    // When scoping to a specific plan, hide standalone workouts that belong to a
    // DIFFERENT plan, but keep unattached (no-plan) workouts and this plan's own.
    // With no plan filter (All Plans), all planDayId-null workouts are returned.
    if (planId !== undefined) {
      // or() is only undefined for an empty arg list; with two conditions it is
      // always defined, but narrow explicitly so we never push undefined.
      const planScope = or(isNull(workoutLogs.planId), eq(workoutLogs.planId, planId));
      if (planScope) conditions.push(planScope);
    }

    let query = db
      .select()
      .from(workoutLogs)
      .where(and(...conditions))
      .orderBy(desc(workoutLogs.date))
      .$dynamic();

    if (sqlLimit !== undefined) {
      query = query.limit(sqlLimit);
    }

    return await query;
  }

  private buildTimelineEntries(
    scheduledDays: Awaited<ReturnType<TimelineStorage["fetchScheduledDays"]>>["scheduledDays"],
    linkedWorkouts: WorkoutLog[],
    standaloneWorkouts: WorkoutLog[],
    today: string,
    planNameById: Map<string, string>,
    absences: AbsenceRange[],
  ): { entries: TimelineEntry[]; suppressedPlanDayIds: Set<string> } {
    const entries: TimelineEntry[] = [];
    const suppressedPlanDayIds = new Set<string>();

    // Nothing stops several logs pointing at one plan day (the plan-day picker
    // offers days already logged), so they are grouped rather than written into
    // a last-write-wins Map that hid all but one — C16
    // (CODEBASE_ANALYSIS_2026-10-03). The first, the newest in the linked
    // read's order, stands in for the plan day; the rest show as logs of their own.
    const workoutsByPlanDayId = groupWorkoutLogsByPlanDayId(linkedWorkouts);

    for (const row of scheduledDays) {
      const day = row.planDay;
      if (!day.scheduledDate) continue;
      const [linkedLog, ...otherLogs] = workoutsByPlanDayId.get(day.id) ?? [];
      if (linkedLog) {
        // A logged workout shows what the athlete actually did — never overridden.
        entries.push(
          createLinkedWorkoutEntry(day, linkedLog, { planName: row.planName, planId: row.planId }),
        );
        for (const log of otherLogs) {
          entries.push(createStandaloneWorkoutEntry(log, planNameById));
        }
      } else {
        const override = deriveRaceDayOverride(day.scheduledDate, row.raceDate);
        if (override) suppressedPlanDayIds.add(day.id);
        entries.push(
          createPlannedDayEntry(
            day,
            day.scheduledDate,
            { planName: row.planName, planId: row.planId, retiredOn: row.retiredOn },
            today,
            override,
            isDateExcused(day.scheduledDate, absences),
          ),
        );
      }
    }

    for (const log of standaloneWorkouts) {
      entries.push(createStandaloneWorkoutEntry(log, planNameById));
    }

    return { entries, suppressedPlanDayIds };
  }

  /**
   * The un-windowed multi-source merge every timeline read starts from:
   * scheduled plan days, their linked logs and standalone logs, each base
   * source capped at `sqlOverFetch` rows (newest first, by the date each entry
   * is shown on) and, when `before` is given, restricted to entries dated
   * strictly earlier than it. `sourceTruncated` reports whether a base source
   * hit its cap, which is the only way a caller can tell "that was everything"
   * from "the SQL window ended here".
   */
  private async loadMergedEntries(
    userId: string,
    planId: string | undefined,
    sqlOverFetch: number | undefined,
    before?: string,
  ): Promise<{
    entries: TimelineEntry[];
    suppressedPlanDayIds: Set<string>;
    today: string;
    sourceTruncated: boolean;
  }> {
    // ⚡ Bolt Performance Optimization: resolveUserToday (reads `users`) and
    // fetchScheduledDays (reads `trainingPlans`/`planDays`) touch unrelated
    // tables and have no data dependency between them — `today` isn't
    // consumed until buildTimelineEntries below, well after this point. This
    // is the primary loader behind every Timeline page load and every AI
    // coach turn (buildAIContext -> getTimeline), so halving these two
    // sequential round-trips into one is a real win on a very hot path.
    //
    // fetchAbsences joins the same wave for the same reason: it reads a third
    // unrelated table and is not consumed until buildTimelineEntries either.
    const [today, { scheduledDays, planNameById, retiredDayScope }, absences] = await Promise.all([
      resolveUserToday(userId),
      this.fetchScheduledDays(userId, planId, sqlOverFetch, before),
      this.fetchAbsences(userId),
    ]);
    const planDayIds = scheduledDays.map((r) => r.planDay.id);

    // W7: planNameById already came from fetchScheduledDays above, so no second
    // trainingPlans query is needed here for the standalone-workout plan names.
    const [linkedWorkouts, standaloneWorkouts] = await Promise.all([
      planDayIds.length > 0
        ? db
            .select()
            .from(workoutLogs)
            .where(and(eq(workoutLogs.userId, userId), inArray(workoutLogs.planDayId, planDayIds)))
            // Newest first, the order un-completing a day folds its logs back in
            // (planService), so the same log stands in for the plan day on every
            // read — C16 (CODEBASE_ANALYSIS_2026-10-03).
            .orderBy(desc(workoutLogs.date), desc(workoutLogs.startedAt), desc(workoutLogs.id))
        : Promise.resolve([]),
      this.fetchStandaloneWorkouts(userId, planId, sqlOverFetch, before, retiredDayScope),
    ]);

    const built = this.buildTimelineEntries(
      scheduledDays,
      linkedWorkouts,
      standaloneWorkouts,
      today,
      planNameById,
      absences,
    );
    const entries = entriesBefore(built.entries, before);
    const { suppressedPlanDayIds } = built;
    const sourceTruncated =
      sqlOverFetch !== undefined &&
      (scheduledDays.length >= sqlOverFetch || standaloneWorkouts.length >= sqlOverFetch);
    return { entries, suppressedPlanDayIds, today, sourceTruncated };
  }

  async getTimeline(
    userId: string,
    planId?: string,
    limit?: number,
    offset?: number,
  ): Promise<TimelineEntry[]> {
    const sqlOverFetch = this.computeSqlOverFetch(limit, offset);
    const { entries, suppressedPlanDayIds } = await this.loadMergedEntries(
      userId,
      planId,
      sqlOverFetch,
    );
    // Window BEFORE hydrating: attachExerciseSets fans out four batch reads keyed
    // by entry ids, so hydrating the full over-fetched merge (offset + 3x limit
    // PER SOURCE — ~3000 entries for the production limit=500 call) did
    // O(over-fetch) hydration for O(limit) returned rows. The reorder is safe:
    // sortAndWindowTimelineEntries sorts by date only (never a hydrated field),
    // and suppressedPlanDayIds is a superset of the window's suppressed ids. The
    // limit === undefined callers (export, email digest) window nothing and keep
    // full hydration.
    const windowed = this.sortAndWindowEntries(entries, limit, offset);
    await this.attachExerciseSets(windowed, suppressedPlanDayIds);
    return windowed;
  }

  /**
   * One cursor page of the timeline (P3), hydrated like `getTimeline`.
   *
   * Without `before` this is the FIRST page and it is anchored on the
   * athlete's today: every entry dated today or later (the whole upcoming
   * schedule, bounded by plan length) plus the most recent `limit` past
   * entries. That is what the timeline renders on open, so the athlete never
   * sees an empty past section behind a long plan. With `before` (the previous
   * page's `nextCursor`) it is `limit` entries dated strictly earlier. Pages
   * never split a calendar date, see `windowTimelinePage`.
   */
  async getTimelinePage(
    userId: string,
    options: { planId?: string; limit: number; before?: string },
  ): Promise<TimelinePageWindow> {
    const { planId, limit, before } = options;
    const sqlOverFetch = this.computeSqlOverFetch(limit);
    const { entries, suppressedPlanDayIds, today, sourceTruncated } = await this.loadMergedEntries(
      userId,
      planId,
      sqlOverFetch,
      before,
    );
    sortAndWindowTimelineEntries(entries);
    let firstPastIndex = entries.findIndex((entry) => entry.date < today);
    if (firstPastIndex === -1) firstPastIndex = entries.length;
    const pageLimit = before === undefined ? firstPastIndex + limit : limit;
    const page = windowTimelinePage(entries, 0, pageLimit, sourceTruncated);
    await this.attachExerciseSets(page.entries, suppressedPlanDayIds);
    return page;
  }

  /**
   * The distinct calendar dates on which this athlete trained — the date of
   * every log that counts as training (`counts_as_training`) plus every plan day
   * marked completed with no log linked to it (within its plan's lifetime,
   * exactly as getTimeline scopes them). A day with a log is dated by the log,
   * as its timeline card is (C44).
   *
   * This is the streak input. The weekly email used to hydrate the athlete's
   * ENTIRE timeline (every plan day, every log, every exercise set and
   * structure block) and keep only the dates, for every subscriber, every
   * Monday. Two DISTINCT projections return the dates for a few hundred
   * bytes.
   *
   * Only logs that count as training, so a synced dog walk no longer keeps the
   * home-card and weekly-email streak alive while the Analytics streak reads 0
   * (C18, CODEBASE_ANALYSIS_2026-10-03). A completed plan day still counts.
   */
  async getCompletedWorkoutDates(userId: string): Promise<Set<string>> {
    const userPlans = await db.query.trainingPlans.findMany({
      where: eq(trainingPlans.userId, userId),
      columns: { id: true, retiredOn: true },
    });
    const planScope = userPlans.length > 0 ? planDaysWithinLifetimes(userPlans) : undefined;

    const [logDates, planDayDates] = await Promise.all([
      db
        .selectDistinct({ date: workoutLogs.date })
        .from(workoutLogs)
        .where(and(eq(workoutLogs.userId, userId), eq(workoutLogs.countsAsTraining, true))),
      planScope
        ? db
            .selectDistinct({ date: planDays.scheduledDate })
            .from(planDays)
            .where(
              and(
                planScope,
                eq(planDays.status, "completed"),
                isNotNull(planDays.scheduledDate),
                // A day with a log was done on the log's date, read above.
                // Its slot added a phantom date that could bridge a streak
                // gap (C44, CODEBASE_ANALYSIS_2026-10-03).
                notExists(
                  db
                    .select({ one: sql`1` })
                    .from(workoutLogs)
                    .where(
                      and(eq(workoutLogs.userId, userId), eq(workoutLogs.planDayId, planDays.id)),
                    ),
                ),
              ),
            )
        : Promise.resolve([] as { date: string | null }[]),
    ]);

    const dates = new Set<string>();
    for (const row of logDates) dates.add(row.date);
    for (const row of planDayDates) if (row.date) dates.add(row.date);
    return dates;
  }

  /**
   * Fetch only upcoming planned workouts directly from DB, the next `limit` of
   * them, or all of them dated up to `through`.
   * Avoids loading the full timeline for AI suggestions.
   */
  async getUpcomingPlannedDays(
    userId: string,
    limit?: number,
    through?: string,
  ): Promise<UpcomingPlannedDay[]> {
    const today = await resolveUserToday(userId);
    return this.readPlannedDays(
      userId,
      and(
        gte(planDays.scheduledDate, today),
        through === undefined ? undefined : lte(planDays.scheduledDate, through),
        // Exclude already-completed/skipped/missed days
        notInArray(planDays.status, ["completed", "skipped", "missed"]),
      ),
      limit,
    );
  }

  /**
   * Every plan day scheduled in `[from, through]`, whatever became of it: what
   * was ahead of the athlete on a day that is now past, when the sessions since
   * done, skipped or missed were still to come.
   */
  async getPlannedDaysBetween(
    userId: string,
    from: string,
    through: string,
  ): Promise<UpcomingPlannedDay[]> {
    return this.readPlannedDays(userId, between(planDays.scheduledDate, from, through));
  }

  /** The athlete's scheduled plan days that meet `condition`, in date order. */
  private async readPlannedDays(
    userId: string,
    condition: SQL | undefined,
    limit?: number,
  ): Promise<UpcomingPlannedDay[]> {
    // Relational query: resolve user's plans first, then pull matching days
    // filtered by plan IDs. Same pattern as fetchScheduledDays.
    const userPlans = await db.query.trainingPlans.findMany({
      where: eq(trainingPlans.userId, userId),
      columns: { id: true, raceDate: true, retiredOn: true },
    });
    if (userPlans.length === 0) return [];
    const raceDateById = new Map<string, string | null>();
    for (const p of userPlans) raceDateById.set(p.id, p.raceDate);

    // Never propose sessions from a plan the athlete has retired — this feeds the
    // coach's "next sessions", so a stale suggestion here is the app actively
    // coaching them back toward the goal they just left.
    const planScope = planDaysWithinLifetimes(userPlans);
    if (!planScope) return [];

    const rows = await db.query.planDays.findMany({
      where: and(planScope, isNotNull(planDays.scheduledDate), condition),
      columns: {
        id: true,
        planId: true,
        scheduledDate: true,
        focus: true,
        mainWorkout: true,
        accessory: true,
        notes: true,
        aiSource: true,
        aiRationale: true,
        aiNoteUpdatedAt: true,
        aiInputsUsed: true,
        expectedDurationMin: true,
        expectedRpe: true,
        priority: true,
        status: true,
      },
      orderBy: asc(planDays.scheduledDate),
      limit,
    });

    const planDayIds = rows.map((r) => r.id);
    const [setsByPlanDayId, blocksByPlanDayId] = await Promise.all([
      fetchPlanDayExerciseSets(planDayIds),
      this.workoutStorage.getWorkoutStructuresByPlanDays(planDayIds),
    ]);

    const upcoming: UpcomingPlannedDay[] = [];
    for (const r of rows) {
      if (r.scheduledDate === null) continue;
      // Same race-day derivation as the timeline, so the coach sees the race day
      // and its light shakeout/recovery context instead of the raw workout.
      const override = deriveRaceDayOverride(r.scheduledDate, raceDateById.get(r.planId));
      const day = toUpcomingPlannedDay(
        r,
        r.scheduledDate,
        override,
        setsByPlanDayId,
        blocksByPlanDayId,
      );
      // Flagged so the coach never saves the derived text back (AI29).
      upcoming.push(override ? { ...day, raceDerived: true } : day);
    }

    return upcoming;
  }
}
