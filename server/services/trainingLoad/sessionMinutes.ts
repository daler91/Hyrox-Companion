// How long a logged session took: the one answer both load models use.
//
// Most logs carry no duration. "Mark complete" on a planned session posts the
// day's text and copies its sets, and the form's duration is optional, so a
// planned run ticked off as done has 8 km on its set and NULL on the log. The
// body-system model has always read such a session's minutes from its sets; the
// UTSS model multiplied by the NULL, so every run logged that way scored zero
// load and the load governor compared the athlete's one timed session with a
// history of nothing. One helper, so the two cannot disagree again about how
// long the same session was.

import { estimatePlannedSession, type PlannedSessionSet } from "@shared/plannedSessionEstimate";
import type { WorkoutLog } from "@shared/schema";
import { storedDistanceToMetersStamped } from "@shared/unitConversion";

import type { TrainingLoadSet } from "./types";

/**
 * Distances handed to the shared estimator are converted to metres first, from
 * each row's own unit stamp, so the estimator is told the metric preference.
 */
export const METRIC_PREFERENCE = "km";

/** The columns of a logged set its minutes are estimated from. */
type TimedSet = Pick<
  TrainingLoadSet,
  | "exerciseName"
  | "customLabel"
  | "reps"
  | "distance"
  | "time"
  | "plannedReps"
  | "plannedDistance"
  | "plannedTime"
  | "distanceUnit"
>;

export interface SessionMinutes {
  readonly minutes: number;
  /** Worked out from the logged sets rather than recorded on the log. */
  readonly estimated: boolean;
}

/** A custom set's label is the better guess at its pace and effort. */
function estimateName(set: TimedSet): string {
  return set.exerciseName === "custom" && set.customLabel ? set.customLabel : set.exerciseName;
}

/** The set's distance in metres, from the row's own unit stamp. */
function distanceInMetres(set: TimedSet, distanceUnit: string | undefined): number | null {
  const rawDistance = set.distance ?? set.plannedDistance;
  return rawDistance == null
    ? null
    : storedDistanceToMetersStamped(rawDistance, set, { distanceUnit });
}

/** A logged set in the shape the shared session estimator reads. Actuals win: this is what was done. */
export function toEstimateSet(set: TimedSet, distanceUnit: string | undefined): PlannedSessionSet {
  return {
    exerciseName: estimateName(set),
    time: set.time ?? set.plannedTime,
    reps: set.reps ?? set.plannedReps,
    distance: distanceInMetres(set, distanceUnit),
  };
}

/**
 * The session's minutes, and whether they were estimated.
 *
 * Logged duration when there is one; otherwise an estimate from the LOGGED
 * sets only. A set-less session whose title says "Easy run" is not given an
 * invented duration: null, it has none to score.
 *
 * The estimate covers the whole session, warm-ups and lifting included,
 * because that is what a typed duration covers: a session must not score
 * differently for the athlete who leaves the field empty.
 */
export function sessionMinutes(
  log: Pick<WorkoutLog, "duration">,
  loggedSets: readonly PlannedSessionSet[],
): SessionMinutes | null {
  if (log.duration != null && log.duration > 0) return { minutes: log.duration, estimated: false };
  if (loggedSets.length === 0) return null;
  const minutes = estimatePlannedSession({
    exerciseSets: loggedSets,
    distanceUnit: METRIC_PREFERENCE,
  }).durationMin;
  return minutes == null ? null : { minutes, estimated: true };
}
