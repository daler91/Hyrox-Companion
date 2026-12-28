import { computeEnergyBalance, type EnergyBalanceSummary } from "@shared/energyBalance";
import type { ActivityLevel, BmrSex } from "@shared/nutritionTargets";
import type { User, WorkoutLog } from "@shared/schema";
import { DEFAULT_SESSION_DURATION_MIN } from "@shared/sessionFuellingTargets";

import { storage } from "../../storage";

const ACTIVITY_LEVELS: ReadonlySet<ActivityLevel> = new Set<ActivityLevel>([
  "sedentary",
  "light",
  "moderate",
  "active",
  "very_active",
]);

function toActivityLevel(value: string | null | undefined): ActivityLevel | null {
  return ACTIVITY_LEVELS.has(value as ActivityLevel) ? (value as ActivityLevel) : null;
}

// Same mapping as the targets calculator: "prefer_not_to_say"/null → neutral BMR.
function toBmrSex(gender: string | null | undefined): BmrSex {
  if (gender === "male") return "male";
  if (gender === "female") return "female";
  return null;
}

/** The profile fields the balance reads from the user row. */
type BmrProfileUser = Pick<User, "bodyweightKg" | "heightCm" | "age" | "gender" | "activityLevel">;

/**
 * Phase 4 — resolve the day's energy balance for the daily summary: the user's
 * BMR profile + the day's logged workouts. Workout `calories` come from
 * Strava/Garmin sync (or manual entry); the static TDEE estimate stands in for
 * the workouts that carry none.
 * Returns null (summary omits the block) when the profile can't support a BMR.
 *
 * ⚡ Bolt: takes the user row the daily summary already read instead of reading
 * it again, so every Nutrition page load runs one `users` query, not two.
 */
export async function resolveDayEnergy(
  userId: string,
  user: BmrProfileUser | undefined,
  date: string,
  intakeKcal: number,
  // ⚡ Bolt: the daily summary passes its once-per-request reader so this and
  // the per-meal session lookup share one workout_logs query.
  loadDayWorkouts: () => Promise<WorkoutLog[]> = () =>
    storage.analytics.getWorkoutLogsByDateRange(userId, date, date),
): Promise<EnergyBalanceSummary | null> {
  // No BMR inputs → no balance; skip the workout read so summaries stay as
  // cheap as before for profiles that can't show one.
  if (!user?.bodyweightKg || !user.heightCm || !user.age) return null;

  let measured = 0;
  let unmeasuredMinutes = 0;
  for (const { calories, duration } of await loadDayWorkouts()) {
    if (calories != null && calories > 0) measured += calories;
    else unmeasuredMinutes += duration || DEFAULT_SESSION_DURATION_MIN;
  }

  return computeEnergyBalance({
    intakeKcal,
    measuredActiveKcal: measured > 0 ? measured : null,
    // Lets the estimate tell a rest day from a session whose calories simply
    // did not sync (audit H14), beside a measured session too.
    unmeasuredMinutes,
    bodyweightKg: user.bodyweightKg ?? null,
    heightCm: user.heightCm ?? null,
    ageYears: user.age ?? null,
    sex: toBmrSex(user.gender),
    activityLevel: toActivityLevel(user.activityLevel),
  });
}
