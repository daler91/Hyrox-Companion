import { estimatePlannedSession } from "@shared/plannedSessionEstimate";
import type { TimelineEntry, User } from "@shared/schema";

import { storage } from "../../storage";
import type { PlannedDayToFuel } from "../../storage/analytics";
import { getRunPaceRatio } from "./runPace";

/** A plan day still to come: the cards the fuelling chip sits on (the web's isPlannedTimelineEntry). */
function isUpcomingPlanned(entry: TimelineEntry): boolean {
  return entry.status === "planned" && Boolean(entry.planDayId);
}

/**
 * Adds `sessionEstimate` to each upcoming planned entry: the duration and RPE
 * its prescription implies, personalised by the athlete's recent run pace. A
 * fuelling target falls back on it when the athlete hasn't set an expected
 * duration or RPE (the app's fuelling chip on each planned card, which can't
 * run the estimate itself). Deterministic only: the per-day AI nudge stays
 * with GET /nutrition/planned-session-estimate/{planDayId}.
 *
 * `athlete` lets a caller that already reads the user row hand over that
 * in-flight read, so the request runs one `users` query, not two.
 */
export async function withSessionEstimates(
  userId: string,
  entries: TimelineEntry[],
  athlete?: Promise<Pick<User, "distanceUnit"> | undefined>,
): Promise<TimelineEntry[]> {
  if (!entries.some(isUpcomingPlanned)) return entries;

  const [user, runPaceRatio] = await Promise.all([
    // The unit only reads a distance set with no unit stamp; a failed read falls back to km.
    (athlete ?? storage.users.getUser(userId)).catch(() => undefined),
    getRunPaceRatio(userId),
  ]);
  const distanceUnit = user?.distanceUnit ?? "km";

  return entries.map((entry) =>
    isUpcomingPlanned(entry)
      ? {
          ...entry,
          sessionEstimate: estimatePlannedSession({
            structureBlocks: entry.structureBlocks,
            exerciseSets: entry.exerciseSets,
            distanceUnit,
            runPaceRatio,
          }),
        }
      : entry,
  );
}

/**
 * The same planned sessions with the duration and RPE the athlete left unset
 * filled from the estimate their Timeline cards use. The Nutrition page took
 * each for an hour of moderate work instead: an easy 25-minute run asked for
 * 30 g of carbs before it and 53 g after, where its card said 0 g and 16 g.
 */
export async function withExpectedEffort(
  userId: string,
  days: PlannedDayToFuel[],
  distanceUnit: string | null | undefined,
): Promise<PlannedDayToFuel[]> {
  const ids = days
    .filter((day) => day.expectedDurationMin == null || day.expectedRpe == null)
    .flatMap((day) => day.planDayId ?? []);
  if (ids.length === 0) return days;

  const [sets, blocks, runPaceRatio] = await Promise.all([
    storage.workouts.getExerciseSetsByPlanDays(ids, userId),
    storage.workouts.getWorkoutStructuresByPlanDays(ids),
    getRunPaceRatio(userId),
  ]);
  return days.map((day) => {
    if (day.planDayId == null) return day;
    const estimate = estimatePlannedSession({
      structureBlocks: blocks.get(day.planDayId),
      exerciseSets: sets.get(day.planDayId),
      distanceUnit: distanceUnit ?? "km",
      runPaceRatio,
    });
    return {
      ...day,
      expectedDurationMin: day.expectedDurationMin ?? estimate.durationMin,
      expectedRpe: day.expectedRpe ?? estimate.rpe,
    };
  });
}
