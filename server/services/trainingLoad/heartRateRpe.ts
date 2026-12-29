// The RPE a logged session's average heart rate corresponds to.
//
// The pure half of services/rpeSuggestion.ts, split out so the load models can
// read it without importing the storage layer (which needs a database to even
// load). Two readers, one answer:
//
//   - rpeSuggestion.ts OFFERS it on the review sheet, and nothing is saved
//     until the athlete taps a value. A heart-rate reading written into `rpe`
//     would feed the coach's fatigue flags a number the athlete never gave.
//   - bodySystemLoad.ts uses it as the effort for an UNRATED session's load
//     estimate, and counts that session as estimated. It is never stored.
//
// The value is the RPE the load model already scores the same as this heart
// rate (`rpeEquivalentOfHrReserve`), so it describes the session the way its
// training load already does.

import { heartRateReflectsEffort, isCyclingSportType } from "@shared/deviceSportTypes";
import type { WorkoutLog } from "@shared/schema";

import { readsAsRide } from "./bodySystemProfiles";
import { hrReserveRatio, rpeEquivalentOfHrReserve } from "./hrModel";
import type { AthleteLoadContext, TrainingLoadSet } from "./types";

/** What says which sport a log's recording was. */
type RecordedSportLog = Pick<WorkoutLog, "focus" | "source" | "deviceActivity">;

export type HeartRateRpeLog = RecordedSportLog & Pick<WorkoutLog, "avgHeartrate">;

/**
 * The sport the recording says this was. A linked log's own focus is the
 * plan's or the athlete's title ("Lower body strength"), so the recording's
 * snapshot is read first. A standalone import's focus IS the sport type,
 * because both mappers write it there.
 */
function recordedSportType(log: RecordedSportLog): string | null {
  const raw = log.deviceActivity?.raw;
  if (raw) return raw.sport_type || raw.type || null;
  return log.source === "strava" || log.source === "garmin" ? log.focus : null;
}

/** Whether this log could get a suggestion from anyone's heart-rate profile. */
export function hasUsableHeartRate(log: HeartRateRpeLog): boolean {
  return (log.avgHeartrate ?? 0) > 0 && heartRateReflectsEffort(recordedSportType(log));
}

/**
 * The log's average power when it can be read against the athlete's FTP, else
 * null. FTP is a cycling number, and a watch's running power runs far above
 * what the same athlete holds on a bike: an easy 45-minute run at 280 W against
 * an FTP of 230 W scored as a session harder than threshold. So only a ride
 * counts; anything else falls back to its RPE or its text, as it does with no
 * power at all.
 *
 * The recording says which sport it was. Two kinds of log have watts without
 * one, and go by their own sets and title: a log combined with its recording,
 * and a Garmin import the athlete renamed, whose sport was only its title.
 */
export function cyclingWatts(
  log: RecordedSportLog & Pick<WorkoutLog, "avgWatts" | "mainWorkout">,
  sets: readonly TrainingLoadSet[],
): number | null {
  if (log.avgWatts == null) return null;
  const isRide =
    isCyclingSportType(recordedSportType(log)) ||
    (!log.deviceActivity?.raw && readsAsRide(log, sets));
  return isRide ? log.avgWatts : null;
}

/**
 * The heart-rate RPE, or null when there is nothing honest to suggest: no
 * average heart rate, a sport whose heart rate does not reflect effort, or no
 * measured max HR or age to read it against (`hrReserveRatio` withholds then).
 * Computed whether or not the athlete has rated the session; the client shows
 * it only while `rpe` is empty, so clearing a rating brings it back.
 */
export function suggestRpeFromHeartRate(
  log: HeartRateRpeLog,
  athlete: AthleteLoadContext | undefined,
): number | null {
  if (!hasUsableHeartRate(log)) return null;
  const hrr = hrReserveRatio(log.avgHeartrate, athlete);
  return hrr == null ? null : rpeEquivalentOfHrReserve(hrr);
}
