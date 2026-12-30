/**
 * What an athlete's other running says about their race run legs.
 *
 * The run legs were read from sets logged as "Run 1K" alone, so an athlete whose
 * running is easy runs, tempo runs, intervals or synced recordings (stored as
 * "Run") was predicted the field's median laps however they ran: six 5 km runs
 * in 18:20, six in 35:00 and none at all gave the same finish.
 *
 * Those runs are not timed 1 km efforts, so they only stand in when there are
 * none, and only the recent ones do. Pure: no AI, no DB.
 */
import { addDaysToISODate, toIsoDateUtc } from "@shared/dateUtils";
import { GENERIC_RUN_PACE_SEC_PER_M, PACE_SEC_PER_M } from "@shared/plannedSessionEstimate";
import { RUN_EXERCISE_NAME } from "@shared/raceSpec";
import { type ExerciseName, isRunningExerciseName } from "@shared/schema";
import { storedDistanceToMetersStamped } from "@shared/unitConversion";

import type { LoggedExerciseSetWithDate } from "../../storage/shared";
import { runSecPerMeter } from "../sessionEstimate/runSpeed";

/** Fitness changes, and an athlete who runs at all has runs this recent. */
const RECENT_RUN_DAYS = 90;

/** One lap of a track. A shorter rep is a sprint, which says little about a 1 km leg. */
const MIN_RUN_METERS = 400;

// Looked up by a runtime name, so read through a Map rather than by indexing.
const PACES: ReadonlyMap<string, number> = new Map(Object.entries(PACE_SEC_PER_M));
const typicalPace = (name: ExerciseName): number => PACES.get(name) ?? GENERIC_RUN_PACE_SEC_PER_M;

/**
 * The pace a race leg is run at, next to the paces the app takes as typical for
 * each kind of run. Race legs are taken to average about half-marathon pace.
 * By the Daniels-Gilbert formula that is 0.80-0.84 of easy pace and within 5%
 * of threshold pace, which is where the table has a tempo run: 0.82 of easy.
 */
const RACE_LEG_PACE = typicalPace("tempo_run");

/**
 * Runs that do not say how hard they were: a synced recording, a treadmill run,
 * and a longer or shorter run logged as "Run 1K". Taken as halfway between easy
 * and tempo, since read as easy a hard 5 km would promise laps nobody has run.
 */
const UNKNOWN_EFFORT_RUNS: ReadonlySet<ExerciseName> = new Set<ExerciseName>([
  "run",
  "treadmill_run",
  RUN_EXERCISE_NAME,
]);
const UNKNOWN_EFFORT_PACE = (typicalPace("easy_run") + typicalPace("tempo_run")) / 2;

/**
 * The race leg (1 km, in seconds) a run points to: as much faster or slower than
 * a race leg's typical pace as the run was than its own kind's. Null when the
 * run has no usable distance and time.
 */
function raceLegFrom(
  name: ExerciseName,
  set: LoggedExerciseSetWithDate,
  distanceUnit: string,
): number | null {
  if (!set.distance || !set.time) return null;
  const meters = storedDistanceToMetersStamped(set.distance, set, { distanceUnit });
  if (meters < MIN_RUN_METERS) return null;
  const pace = runSecPerMeter(meters / (set.time * 60)); // time is minutes app-wide
  if (pace == null) return null;
  const typical = UNKNOWN_EFFORT_RUNS.has(name) ? UNKNOWN_EFFORT_PACE : typicalPace(name);
  return (pace / typical) * RACE_LEG_PACE * 1000;
}

/** The athlete's usable runs of the last 90 days, each with the race leg it points to. */
export function raceLegsFromRuns(
  setsByExercise: ReadonlyMap<ExerciseName, readonly LoggedExerciseSetWithDate[]>,
  distanceUnit: string,
  now: Date,
): Map<LoggedExerciseSetWithDate, number> {
  const from = addDaysToISODate(toIsoDateUtc(now), -RECENT_RUN_DAYS);
  const legs = new Map<LoggedExerciseSetWithDate, number>();
  for (const [name, sets] of setsByExercise) {
    if (!isRunningExerciseName(name)) continue;
    for (const set of sets) {
      const seconds = set.date >= from ? raceLegFrom(name, set, distanceUnit) : null;
      if (seconds != null) legs.set(set, seconds);
    }
  }
  return legs;
}
