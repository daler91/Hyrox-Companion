import { exerciseSets } from "@shared/schema";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../db";
import { calculateTrainingLoad } from "../../services/trainingLoadService";
import { storage } from "../index";
import { resetIntegrationDb, seedUser, seedWorkoutLog } from "./integrationDb";

/**
 * getTrainingLoadSets against the REAL schema. It replaces the full-row
 * getAllExerciseSetsWithDates for the nutrition load, so it must feed the
 * engine the same sets and produce the same scores.
 */
describe("AnalyticsStorage.getTrainingLoadSets (real Postgres)", () => {
  const ALICE = "loadsets-alice";
  const BOB = "loadsets-bob";
  const FROM = "2026-05-01";
  const TO = "2026-05-10";

  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ALICE);
    await seedUser(BOB);
    const { id: first } = await seedWorkoutLog(ALICE, FROM, { focus: "Strength" });
    const { id: last } = await seedWorkoutLog(ALICE, TO, { focus: "Walk", countsAsTraining: false });
    const { id: before } = await seedWorkoutLog(ALICE, "2026-04-30");
    const { id: after } = await seedWorkoutLog(ALICE, "2026-05-11");
    const { id: foreign } = await seedWorkoutLog(BOB, "2026-05-05");
    await db.insert(exerciseSets).values([
      { workoutLogId: first, exerciseName: "back_squat", category: "strength", reps: 5, weight: 100, weightUnit: "kg", notes: "felt heavy" },
      // Only the label says what this is, and only the plan says how much.
      { workoutLogId: first, exerciseName: "custom", customLabel: "Deadlift", category: "strength", plannedReps: 5, plannedWeight: 220, weightUnit: "lbs" },
      { workoutLogId: last, exerciseName: "easy_run", category: "running", distance: 5000, distanceUnit: "m", plannedDistance: 6000, plannedTime: 30 as never },
      { workoutLogId: before, exerciseName: "back_squat", category: "strength", reps: 1, weight: 1 },
      { workoutLogId: after, exerciseName: "back_squat", category: "strength", reps: 1, weight: 1 },
      { workoutLogId: foreign, exerciseName: "back_squat", category: "strength", reps: 1, weight: 1 },
    ]);
  });

  afterAll(resetIntegrationDb);

  it("returns the athlete's sets in the window, both ends and non-training sessions included", async () => {
    const sets = await storage.analytics.getTrainingLoadSets(ALICE, FROM, TO);

    expect(sets.map((set) => set.exerciseName).sort()).toEqual(["back_squat", "custom", "easy_run"]);
    expect(sets.every((set) => !("notes" in set) && !("intensity" in set))).toBe(true);
  });

  it("scores the same daily loads as the full rows", async () => {
    const [logs, slim, full, tags] = await Promise.all([
      storage.analytics.getWorkoutLogsByDateRange(ALICE, FROM, TO),
      storage.analytics.getTrainingLoadSets(ALICE, FROM, TO),
      storage.analytics.getAllExerciseSetsWithDates(ALICE, FROM, TO),
      storage.analytics.getExerciseLoadTags(),
    ]);
    const options = { currentDate: TO, weightUnit: "kg", distanceUnit: "km" };

    const fromSlim = calculateTrainingLoad(logs, slim, tags, options);

    expect(fromSlim).toEqual(calculateTrainingLoad(logs, full, tags, options));
    expect(fromSlim.dailyLoads.some((day) => day.utss > 0)).toBe(true);
  });
});
