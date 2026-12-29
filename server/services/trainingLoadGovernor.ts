import { LOAD_GOVERNOR_CUE_PREFIX } from "@shared/coachNotes";
import { dayDiff as daysBetween, toIsoDateUtc } from "@shared/dateUtils";
import { GENERIC_RUN_PACE_SEC_PER_M, PACE_SEC_PER_M } from "@shared/plannedSessionEstimate";
import type { InsertExerciseSet, TrainingLoadOverview, WorkoutSuggestion } from "@shared/schema";
import { readWrittenSessionMinutes } from "@shared/sessionTextDuration";
import {
  displayDistanceToStored,
  formatDistanceFromMeters,
  stampForPreferences,
  storedDistanceToMetersStamped,
  type UnitPreferences,
} from "@shared/unitConversion";
import { minutes, minutesOrAbsent } from "@shared/units";

import {
  type LoadGovernorSuggestion,
  type PromptExerciseForLoad,
  type UpcomingWorkoutForLoad,
} from "./trainingLoadService";
import { liftKey } from "./workoutEngine/loadMath";

// Re-export the suggestion type so consumers can import it alongside the builder.
export type { LoadGovernorSuggestion } from "./trainingLoadService";

// Load Governor — turns a TrainingLoadOverview + upcoming workouts into coaching
// suggestions (downshifting risky sessions, ACWR on-ramps, etc.). Extracted from
// trainingLoadService.ts (review L5) so the core load *calculation* and the
// *suggestion* generation live in focused, separately-testable modules.

// Words that say what a session is not ("avoid hills", "not to failure") or
// use a session word for something else ("rest intervals", "track your RPE").
const NOT_THE_SESSION =
  /\b(?:(?:no|not|avoid(?:ing)?|without|skip)\b[^.,;\n]*|rest(?:ing)? intervals?\b|keep track\b|track your\b)/g;
// How slowly a weight is lowered and lifted ("tempo 3-1-1", "3/0/1 tempo"),
// which is no tempo run and not hard work: beside an easy run it read as a hard
// one, and protecting the legs swapped the whole day for a recovery run.
const LIFTING_TEMPO = /\btempo:? ?\d(?:[-/]\d){2,3}\b|\b\d(?:[-/]\d){2,3} tempo\b/g;

function workoutText(workout: UpcomingWorkoutForLoad): string {
  return [workout.focus, workout.mainWorkout, workout.accessory ?? "", workout.notes ?? ""]
    .join("\n")
    .toLowerCase()
    .replaceAll(LIFTING_TEMPO, " ")
    .replaceAll(NOT_THE_SESSION, " ");
}

function hasExercise(workout: UpcomingWorkoutForLoad, names: ReadonlySet<string>): boolean {
  return Boolean(workout.exerciseDetails?.some((exercise) => names.has(exercise.exerciseName)));
}

/** Says the work is a run. A race simulation is runs between stations. */
const RUN_WORDS =
  /\b(?:runs?|running|jogs?|jogging|sprint(?:s|ing)?|track|fartleks?|simulations?)\b/;
/** Hard work in any sport: a run only when the text names no other. */
const INTENSITY_WORDS = [
  /\b(?:sprint(?:s|ing)?|intervals?|track|hills?|threshold|tempo|fartleks?|simulations?)\b/,
  /\b(?:vo2|vo2\s?max|zone\s*[45]|z[45]|race[\s-]pace)\b/,
];
const OTHER_WORK_WORDS = [
  /\b(?:ski(?:erg)?|row(?:s|er|ing)?|swim(?:s|ming)?|erg|elliptical)\b/,
  /\b(?:(?:air|watt)?bik(?:e|es|ing)|cycl(?:e|es|ing)|rid(?:e|es|ing))\b/,
  /\b(?:sleds?|squats?|deadlifts?|lunges?|press(?:es)?|strength)\b/,
];
const STRENGTH_WORDS = /\b(?:squats?|deadlifts?|lunges?|leg press(?:es)?|sleds?|strength)\b/;
const HIGH_TAX_WORDS =
  /\b(?:(?:heavy|max|1rm|failure|amraps?|high[-\s]?volume|hard|threshold)\b|90\s?%)/;
const BRAKING_WORDS = /\b(?:downhills?|long runs?|road runs?|hard descents?)\b/;

function namesAny(text: string, words: readonly RegExp[]): boolean {
  return words.some((pattern) => pattern.test(text));
}

function isStrengthWorkout(workout: UpcomingWorkoutForLoad): boolean {
  return Boolean(workout.exerciseDetails?.some((exercise) => exercise.category === "strength")) ||
    STRENGTH_WORDS.test(workoutText(workout));
}

// ⚡ Bolt Performance Optimization: these exercise-name lists are matched against
// on every upcoming workout, for every load-governor suggestion rule (up to a
// few hundred `hasExercise` calls per `buildLoadGovernorSuggestions` run - see
// applySuggestionRules/applyOnrampSuggestions below). Hoisting them to
// module-scope Sets means the Set is built once at import time instead of once
// per call, cutting the throwaway array + Set allocations that were happening
// on every single predicate check.
const HIGH_TAX_STRENGTH_EXERCISES = new Set([
  "deadlift",
  "romanian_deadlift",
  "good_morning",
  "back_squat",
  "front_squat",
  "leg_press",
  "lunges",
  "bulgarian_split_squat",
  "sled_push",
  "sandbag_lunges",
]);
const HIGH_INTENSITY_RUN_EXERCISES = new Set([
  "interval_run",
  "hill_repeats",
  "tempo_run",
  "fartlek_run",
  "sprints",
  "treadmill_intervals",
]);
const BRAKING_RUN_EXERCISES = new Set(["long_run"]);
const PLYO_OR_SPEED_EXERCISES = new Set(["box_jumps", "burpee_broad_jump", "jump_rope"]);

function isHighTaxStrengthWorkout(workout: UpcomingWorkoutForLoad): boolean {
  return isStrengthWorkout(workout) &&
    (hasExercise(workout, HIGH_TAX_STRENGTH_EXERCISES) || HIGH_TAX_WORDS.test(workoutText(workout)));
}

/** The day's text as its separate pieces: "squats 5 x 5, then a tempo run" is two. */
function textParts(workout: UpcomingWorkoutForLoad): string[] {
  return workoutText(workout).split(/[.,;\n+&]|\bthen\b/);
}

/**
 * A hard or a braking run written beside a table that holds none, which the
 * parse can miss. It has to be named outright, in the workout and not the notes:
 * a warm-up jog, squats at "tempo 3-1-1" or "fresh for tomorrow's intervals"
 * would otherwise swap the squats for a recovery run.
 */
function namesUntabledRun(workout: UpcomingWorkoutForLoad): boolean {
  return textParts({ ...workout, notes: undefined }).some(
    (part) =>
      RUN_WORDS.test(part) && (namesAny(part, INTENSITY_WORDS) || BRAKING_WORDS.test(part)),
  );
}

/**
 * A day with an exercise table is a running day when the table holds a run, its
 * title says so, or its text names a hard one the table is missing. A day of text
 * alone is one when it names a run, or names hard work and no other kind of
 * training ("3 x 8 min at threshold").
 */
function isRunningWorkout(workout: UpcomingWorkoutForLoad): boolean {
  const details = workout.exerciseDetails ?? [];
  if (
    details.some((exercise) => exercise.category === "running") ||
    hasExercise(workout, HIGH_INTENSITY_RUN_EXERCISES) ||
    hasExercise(workout, BRAKING_RUN_EXERCISES)
  ) {
    return true;
  }
  if (details.length > 0) {
    return RUN_WORDS.test(workout.focus.toLowerCase()) || namesUntabledRun(workout);
  }
  const text = workoutText(workout);
  return (
    RUN_WORDS.test(text) || (namesAny(text, INTENSITY_WORDS) && !namesAny(text, OTHER_WORK_WORDS))
  );
}

/** Hard work of any kind, which is what the overall-load (ACWR) rules act on. */
function isHighIntensity(workout: UpcomingWorkoutForLoad): boolean {
  return (
    hasExercise(workout, HIGH_INTENSITY_RUN_EXERCISES) ||
    namesAny(workoutText(workout), INTENSITY_WORDS)
  );
}

/**
 * Hard RUNNING, which is what the hamstring, quad and Achilles rules act on. The
 * hard words have to be about the run: read over the whole text, "SkiErg
 * Threshold" and "Tempo back squat" were hard runs, and protecting the Achilles
 * turned them into one the day had not asked for.
 */
function isHighIntensityRun(workout: UpcomingWorkoutForLoad): boolean {
  if (hasExercise(workout, HIGH_INTENSITY_RUN_EXERCISES)) return true;
  if (!isRunningWorkout(workout)) return false;
  return textParts(workout).some(
    (part) =>
      namesAny(part, INTENSITY_WORDS) &&
      (RUN_WORDS.test(part) || !namesAny(part, OTHER_WORK_WORDS)),
  );
}

function isBrakingRun(workout: UpcomingWorkoutForLoad): boolean {
  return hasExercise(workout, BRAKING_RUN_EXERCISES) || BRAKING_WORDS.test(workoutText(workout));
}

function isPlyoOrSpeed(workout: UpcomingWorkoutForLoad): boolean {
  return isHighIntensityRun(workout) || hasExercise(workout, PLYO_OR_SPEED_EXERCISES);
}

/**
 * Minutes of easy running to prescribe when the day being downshifted has no
 * run of its own to take a length from. `exercise_sets.time` is MINUTES
 * (docs/adr-units.md).
 */
const SYNTHESIZED_RECOVERY_RUN_MINUTES = 30;

/**
 * Less easy running than this is not a session. Eight 100 m sprints beside the
 * squats are 800 m, so such a day gets the run a day without one does.
 */
const MIN_RECOVERY_RUN_MINUTES = 10;

// Stamped on every row the governor writes, so a later pass can tell its own
// downshift apart from the athlete's prescription.
const RECOVERY_ROW_NOTE = "Load governor downshift: flat, low-intensity aerobic session.";
const REDUCED_ROW_NOTE = "Load governor: reduced volume.";

/** How much easy running a downshifted day asks for: a distance or a time, never both. */
type RecoveryRunLength = { readonly meters: number } | { readonly minutes: number };

function recoveryRunMinutes(meters: number): number {
  return (meters * (PACE_SEC_PER_M.recovery_run ?? GENERIC_RUN_PACE_SEC_PER_M)) / 60;
}

/**
 * The running the day already prescribes, all of it: 6 x 800 m is six rows and
 * 4.8 km, and taking the first row alone made it an 800 m recovery run.
 *
 * Distances when every row has one, through each row's own unit stamp. Rows
 * with only a time (a 40-minute tempo) make it a time, with any distances
 * beside them counted at recovery pace. A day with no table is read from its text.
 */
function plannedRunLength(
  workout: UpcomingWorkoutForLoad,
  preferences: UnitPreferences,
): RecoveryRunLength | null {
  const details = workout.exerciseDetails ?? [];
  if (details.length === 0) {
    const written = isRunningWorkout(workout) ? readWrittenSessionMinutes(workout) : null;
    return written == null ? null : { minutes: written };
  }
  let meters = 0;
  let timedMinutes = 0;
  for (const run of details) {
    if (run.category !== "running") continue;
    if (run.distance) meters += storedDistanceToMetersStamped(run.distance, run, preferences);
    else timedMinutes += run.time ?? 0;
  }
  if (timedMinutes > 0) return { minutes: Math.round(timedMinutes + recoveryRunMinutes(meters)) };
  return meters > 0 ? { meters } : null;
}

/**
 * The length of the easy run that replaces the day.
 *
 * Never a distance AND a time, which between them dictate PACE, and slowing
 * down is the whole point of a downshift: a 5 km tempo in 22 minutes came back
 * as a "recovery run" of 5 km in 22 minutes (audit M24). And never neither,
 * which is a blank prescription: a day with no run to speak of (a strength
 * session locked out by ACWR danger) gets a time-only easy run instead.
 */
function recoveryRunLength(
  workout: UpcomingWorkoutForLoad,
  preferences: UnitPreferences,
): RecoveryRunLength {
  const planned = plannedRunLength(workout, preferences);
  if (planned) {
    const easyMinutes = "meters" in planned ? recoveryRunMinutes(planned.meters) : planned.minutes;
    if (easyMinutes >= MIN_RECOVERY_RUN_MINUTES) return planned;
  }
  return { minutes: SYNTHESIZED_RECOVERY_RUN_MINUTES };
}

/** Replace the day's rows with a single easy aerobic run of `length`. */
function buildEasyRunRows(
  planDayId: string,
  length: RecoveryRunLength,
  preferences: UnitPreferences,
): InsertExerciseSet[] {
  return [{
    planDayId,
    workoutLogId: null,
    exerciseName: "recovery_run",
    customLabel: null,
    category: "running",
    setNumber: 1,
    reps: null,
    weight: null,
    distance:
      "meters" in length
        ? displayDistanceToStored(length.meters, "m", preferences.distanceUnit ?? "km")
        : null,
    time: "minutes" in length ? minutes(length.minutes) : null,
    ...stampForPreferences(preferences),
    plannedReps: null,
    plannedWeight: null,
    plannedDistance: null,
    plannedTime: null,
    notes: RECOVERY_ROW_NOTE,
    confidence: 95,
    sortOrder: 0,
  }];
}

const RECOVERY_RUN_LEAD = "Flat low-intensity aerobic run";

/** The run in words. The same length its row carries, in the athlete's own unit. */
function easyRunRecommendation(length: RecoveryRunLength, preferences: UnitPreferences): string {
  const amount =
    "meters" in length
      ? formatDistanceFromMeters(length.meters, preferences.distanceUnit ?? "km")
      : `${length.minutes} min`;
  return `${RECOVERY_RUN_LEAD} - ${amount}. Keep effort conversational and avoid hills, sprints, track work, and downhill braking.`;
}

// The hardest downshift swaps the session for a flat, low-intensity recovery
// run, so the converted day's title becomes this. Used to rename the `focus`
// (title) field and to contrast against the original prescription.
const RECOVERY_RUN_FOCUS = "Recovery Run";

// How the governor responds, graduated by how serious the restriction is:
// - recovery (danger):  swap the whole session for a flat recovery run.
// - reduce   (caution): keep the session's type/title, trim ~1/3 of the volume.
// - cap      (on-ramp): keep the session's type/title, trim ~1/5 of the volume.
type DownshiftMode = "recovery" | "reduce" | "cap";

// Fraction of each exercise's sets KEPT for the softer (reduce/cap) downshifts.
const KEEP_FRACTION: Record<"reduce" | "cap", number> = { reduce: 2 / 3, cap: 4 / 5 };

function workoutSuggestion(
  workout: UpcomingWorkoutForLoad,
  targetField: WorkoutSuggestion["targetField"],
  action: WorkoutSuggestion["action"],
  recommendation: string,
  rationale: string,
  priority: WorkoutSuggestion["priority"],
): WorkoutSuggestion {
  return {
    workoutId: workout.id,
    workoutDate: workout.date,
    workoutFocus: workout.focus,
    targetField,
    action,
    recommendation,
    rationale,
    priority,
  };
}

function reducedSummary(mode: "reduce" | "cap"): string {
  return mode === "reduce"
    ? "Reduced-volume version of the planned session (about a third fewer sets). Hold the exercise selection and technique, and keep effort easy to moderate rather than chasing intensity."
    : "On-ramp: the planned session with about a fifth fewer sets. Ease back toward full load over the next few days and keep effort controlled.";
}

// Starts with LOAD_GOVERNOR_CUE_PREFIX so appending it replaces, rather than
// stacks on, the governor cue an earlier coach run left in the notes.
function reducedCue(mode: "reduce" | "cap"): string {
  return mode === "reduce"
    ? `${LOAD_GOVERNOR_CUE_PREFIX}: cut total volume by about a third (fewer sets/intervals), hold the exercise selection, and keep effort easy to moderate.`
    : `${LOAD_GOVERNOR_CUE_PREFIX} on-ramp: trim total volume by about a fifth and keep effort controlled while load ramps back up.`;
}

// Drop trailing sets per exercise: keep the first round(count * keepFraction)
// sets (min 1) of each exercise, preserving order and selection. Returns
// undefined when nothing is dropped (e.g. every exercise is a single set) so the
// caller can fall back to a notes cue instead of rewriting identical rows.
// An exercise is its liftKey: every custom one is stored as "custom", so by
// name alone three of them were one exercise and trimming it removed the last.
function buildReducedRows(
  planDayId: string,
  workout: UpcomingWorkoutForLoad,
  keepFraction: number,
): InsertExerciseSet[] | undefined {
  const rows = workout.exerciseDetails ?? [];
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(liftKey(row), (counts.get(liftKey(row)) ?? 0) + 1);

  const kept: PromptExerciseForLoad[] = [];
  const usedByExercise = new Map<string, number>();
  for (const row of rows) {
    const exercise = liftKey(row);
    const keep = Math.max(1, Math.round((counts.get(exercise) ?? 1) * keepFraction));
    const used = usedByExercise.get(exercise) ?? 0;
    if (used >= keep) continue;
    usedByExercise.set(exercise, used + 1);
    kept.push(row);
  }
  if (kept.length === rows.length) return undefined;

  const setNumberByExercise = new Map<string, number>();
  return kept.map((row, index) => {
    const exercise = liftKey(row);
    const setNumber = (setNumberByExercise.get(exercise) ?? 0) + 1;
    setNumberByExercise.set(exercise, setNumber);
    return {
      planDayId,
      workoutLogId: null,
      exerciseName: row.exerciseName,
      customLabel: row.customLabel ?? null,
      category: row.category ?? "conditioning",
      setNumber,
      reps: row.reps ?? null,
      weight: row.weight ?? null,
      distance: row.distance ?? null,
      time: minutesOrAbsent(row.time ?? null),
      weightUnit: row.weightUnit ?? null,
      distanceUnit: row.distanceUnit ?? null,
      plannedReps: null,
      plannedWeight: null,
      plannedDistance: null,
      plannedTime: null,
      notes: REDUCED_ROW_NOTE,
      confidence: 95,
      sortOrder: index,
    };
  });
}

function buildRecoverySuggestion(
  workout: UpcomingWorkoutForLoad,
  rationale: string,
  rationaleCode: string,
  priority: WorkoutSuggestion["priority"],
  preferences: UnitPreferences,
): LoadGovernorSuggestion {
  const length = recoveryRunLength(workout, preferences);
  return {
    rationaleCode,
    focusOverride: RECOVERY_RUN_FOCUS,
    suggestion: workoutSuggestion(workout, "mainWorkout", "replace", easyRunRecommendation(length, preferences), rationale, priority),
    structuredSetRows: workout.exerciseDetails?.length
      ? buildEasyRunRows(workout.id, length, preferences)
      : undefined,
  };
}

// reduce/cap keep the session's type and title and only trim volume. Structured
// days get their rows trimmed (the exercise table is the source of truth);
// free-text days (or days with nothing droppable) get a notes cue so the
// athlete's own prescription is preserved rather than overwritten.
function buildReducedSuggestion(
  workout: UpcomingWorkoutForLoad,
  rationale: string,
  rationaleCode: string,
  mode: "reduce" | "cap",
  priority: WorkoutSuggestion["priority"],
): LoadGovernorSuggestion {
  const reducedRows = workout.exerciseDetails?.length
    ? buildReducedRows(workout.id, workout, KEEP_FRACTION[mode])
    : undefined;
  if (reducedRows) {
    return {
      rationaleCode,
      suggestion: workoutSuggestion(workout, "mainWorkout", "replace", reducedSummary(mode), rationale, priority),
      structuredSetRows: reducedRows,
    };
  }
  return {
    rationaleCode,
    suggestion: workoutSuggestion(workout, "notes", "append", reducedCue(mode), rationale, priority),
  };
}

// The day is already this governor's recovery run. Its own text ("avoid hills,
// sprints, track work") reads as a hard run, so every pass re-downshifted it,
// and rebuilding from the recovery_run row it wrote kept neither a distance
// nor a time: the 30-minute run became a blank row.
function isGovernorRecoveryDay(workout: UpcomingWorkoutForLoad): boolean {
  const rows = workout.exerciseDetails ?? [];
  if (rows.length > 0) {
    return rows.every((row) => row.exerciseName === "recovery_run" && row.notes === RECOVERY_ROW_NOTE);
  }
  return workout.mainWorkout.trim().startsWith(RECOVERY_RUN_LEAD);
}

// The governor already trimmed this day's sets. reduce/cap keep a fraction of
// whatever rows are there, so cutting its own output again compounded the cut
// on every pass (9 → 6 → 4 → 2 sets).
function isGovernorReducedDay(workout: UpcomingWorkoutForLoad): boolean {
  return Boolean(workout.exerciseDetails?.some((row) => row.notes === REDUCED_ROW_NOTE));
}

// A day the governor already downshifted is held, not downshifted again: the
// first downshift is measured from the athlete's prescription, every later one
// would be measured from the governor's own output. A reduced day can still
// escalate to a recovery run; nothing escalates past one.
// AI14 (CODEBASE_ANALYSIS_2026-10-03)
function isAlreadyDownshifted(workout: UpcomingWorkoutForLoad, mode: DownshiftMode): boolean {
  return isGovernorRecoveryDay(workout) || (mode !== "recovery" && isGovernorReducedDay(workout));
}

function buildSuggestion(
  workout: UpcomingWorkoutForLoad,
  rationale: string,
  rationaleCode: string,
  mode: DownshiftMode,
  preferences: UnitPreferences,
  priority: WorkoutSuggestion["priority"] = "high",
): LoadGovernorSuggestion {
  if (isAlreadyDownshifted(workout, mode)) {
    // The suggestion is what the first pass wrote; the caller writes nothing.
    const recommendation =
      mode === "recovery" || isGovernorRecoveryDay(workout)
        ? easyRunRecommendation(recoveryRunLength(workout, preferences), preferences)
        : reducedSummary(mode);
    return {
      rationaleCode,
      held: true,
      suggestion: workoutSuggestion(workout, "mainWorkout", "replace", recommendation, rationale, priority),
    };
  }
  return mode === "recovery"
    ? buildRecoverySuggestion(workout, rationale, rationaleCode, priority, preferences)
    : buildReducedSuggestion(workout, rationale, rationaleCode, mode, priority);
}

function restrictionIds(summary: TrainingLoadOverview): Set<string> {
  return new Set(summary.activeRestrictions.map((restriction) => restriction.id));
}

interface SuggestionRule {
  readonly restrictionId: string; readonly maxDaysAhead: number; readonly mode: DownshiftMode;
  readonly matches: (workout: UpcomingWorkoutForLoad) => boolean; readonly rationale: (summary: TrainingLoadOverview) => string;
  readonly priority?: WorkoutSuggestion["priority"];
}

/** What every pass of one governor run reads, and the claims and suggestions it adds to. */
interface GovernorRun {
  readonly summary: TrainingLoadOverview;
  /** Date order. */
  readonly workouts: readonly UpcomingWorkoutForLoad[];
  readonly currentDate: string;
  readonly preferences: UnitPreferences;
  readonly usedWorkoutIds: Set<string>;
  readonly suggestions: LoadGovernorSuggestion[];
}

function applySuggestionRules(run: GovernorRun, rules: readonly SuggestionRule[]): void {
  const { summary, workouts, currentDate, preferences, usedWorkoutIds, suggestions } = run;
  const restrictions = restrictionIds(summary);

  // Pre-filter rules to only those whose restriction is currently active
  const applicableRules = rules.filter(rule => restrictions.has(rule.restrictionId));
  if (applicableRules.length === 0) return;

  for (const workout of workouts) {
    if (usedWorkoutIds.has(workout.id)) continue;

    // Calculate daysAhead only once per workout instead of inside the loop
    const daysAhead = daysBetween(currentDate, workout.date);
    if (daysAhead < 0) continue;

    let matchedRule: SuggestionRule | undefined;
    for (const candidate of applicableRules) {
      if (daysAhead <= candidate.maxDaysAhead && candidate.matches(workout)) {
        matchedRule = candidate;
        break;
      }
    }

    if (!matchedRule) continue;
    suggestions.push(buildSuggestion(workout, matchedRule.rationale(summary), matchedRule.restrictionId, matchedRule.mode, preferences, matchedRule.priority));
    usedWorkoutIds.add(workout.id);
  }
}

function applyOnrampSuggestions(run: GovernorRun): void {
  const { summary, workouts, currentDate, preferences, usedWorkoutIds, suggestions } = run;
  const restrictions = restrictionIds(summary);
  if (!restrictions.has("acwr_onramp")) return;

  const rule: SuggestionRule = {
    restrictionId: "acwr_onramp",
    maxDaysAhead: 3,
    mode: "cap",
    matches: (candidate) => isHighIntensity(candidate) || isStrengthWorkout(candidate),
    rationale: () =>
      "Recent training load is below the 28-day baseline, so this session starts a 3-day on-ramp instead of jumping straight back to peak load.",
    priority: "medium",
  };
  let onrampCount = 0;
  for (const workout of workouts) {
    if (onrampCount >= 3) return;
    if (usedWorkoutIds.has(workout.id)) continue;

    const daysAhead = daysBetween(currentDate, workout.date);
    if (daysAhead < 0 || daysAhead > rule.maxDaysAhead || !rule.matches(workout)) continue;

    suggestions.push(buildSuggestion(workout, rule.rationale(summary), rule.restrictionId, rule.mode, preferences, rule.priority));
    usedWorkoutIds.add(workout.id);
    onrampCount += 1;
  }
}

export function buildLoadGovernorSuggestions(
  summary: TrainingLoadOverview,
  upcomingWorkouts: readonly UpcomingWorkoutForLoad[],
  // The athlete's calendar date (buildAIContext puts it on
  // TrainingContext.currentDate). The UTC day is only a fallback for callers
  // with no athlete in scope.
  currentDate = toIsoDateUtc(new Date()),
  // The athlete's units: what an unstamped row's distance is in, and what the
  // recovery run is written in.
  preferences: UnitPreferences = {},
): LoadGovernorSuggestion[] {
  // ⚡ Bolt Performance Optimization:
  // Fast string comparison for YYYY-MM-DD dates instead of localeCompare.
  // Avoids unnecessary overhead since ISO dates sort lexicographically.
  const ordered = [...upcomingWorkouts].sort((a, b) => {
    if (a.date < b.date) return -1;
    if (a.date > b.date) return 1;
    return 0;
  });
  const run: GovernorRun = {
    summary,
    workouts: ordered,
    currentDate,
    preferences,
    usedWorkoutIds: new Set<string>(),
    suggestions: [],
  };

  // Passes run in DESCENDING SEVERITY, because each one claims the workouts it
  // acts on into `usedWorkoutIds` and later passes skip them.
  //
  // The order used to be: vector rules, then acwr_yellow_guard, then
  // acwr_danger_lock. Both of those are inversions. A "reduce"-mode vector rule
  // could claim a session and leave the danger-level ACWR lock — a "recovery"
  // downshift — unable to touch it, and the yellow guard could do the same to
  // the danger lock. The athlete got the milder of two restrictions precisely
  // when the more serious one applied (audit M23).
  //
  // 1. Vector rules that downshift to RECOVERY. Same severity as the ACWR
  //    danger lock below — both replace the session — so the tie is broken in
  //    favour of the more specific rationale ("hamstring strain" tells the
  //    athlete more than "ACWR is high"). The ACTION is identical either way.
  applySuggestionRules(run, [
    { restrictionId: "posterior_chain_velocity_lock", maxDaysAhead: 2, mode: "recovery",
      matches: isHighIntensityRun,
      rationale: () =>
        "Gym log shows high posterior-chain strain, so this high-velocity run is downshifted to protect hamstrings while preserving aerobic volume.",
    },
    { restrictionId: "elastic_tendon_speed_guard", maxDaysAhead: 3, mode: "recovery",
      matches: isPlyoOrSpeed,
      rationale: () =>
        "Seven-day elastic tendon load is high, so speed and plyometric work is downshifted to protect the Achilles and plantar fascia.",
    },
  ]);

  // 2. ACWR danger lock — the most serious ACWR signal, and a full recovery
  //    downshift. It must outrank everything that merely REDUCES below.
  applySuggestionRules(run, [{
    restrictionId: "acwr_danger_lock", maxDaysAhead: 4, mode: "recovery",
    matches: (workout) => isHighIntensity(workout) || isStrengthWorkout(workout),
    rationale: (loadSummary) =>
      `ACWR is ${loadSummary.acwr ?? "above target"}, so high-intensity training is downshifted to guide load back toward the chronic baseline.`,
  }]);

  // 3. Vector rules that only REDUCE.
  applySuggestionRules(run, [{
    restrictionId: "anterior_chain_braking_guard", maxDaysAhead: 3, mode: "reduce",
    matches: (workout) => isRunningWorkout(workout) && (isBrakingRun(workout) || isHighIntensityRun(workout)),
    rationale: () =>
      "Gym log shows high quad and patellar strain, so this run is shifted to a flat low-intensity session to reduce knee braking load.",
  }]);

  // 4. ACWR yellow guard — a softening, not a lock.
  applySuggestionRules(run, [{
    restrictionId: "acwr_yellow_guard", maxDaysAhead: 2, mode: "reduce",
    matches: (workout) => isHighIntensity(workout) || isHighTaxStrengthWorkout(workout),
    rationale: (loadSummary) =>
      `ACWR is ${loadSummary.acwr ?? "above target"}, so this higher-tax session is softened while acute load settles back toward the chronic baseline.`,
    priority: "medium",
  }]);

  // 5. On-ramp nudges, the mildest thing the governor does.
  applyOnrampSuggestions(run);

  return run.suggestions;
}
