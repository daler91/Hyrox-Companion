import { exerciseSets } from "@shared/schema";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../db";
import { findPersonalRecordAchievements } from "../../services/personalRecordAchievements";
import { storage } from "../index";
import { resetIntegrationDb, seedUser, seedWorkoutLog } from "./integrationDb";

/**
 * The `exerciseNames` filter against the REAL schema. A workout save judges its
 * records on the history of its own exercises, so it must celebrate exactly
 * what the athlete's whole history would.
 */
describe("AnalyticsStorage.getExerciseSetsForPersonalRecords exerciseNames (real Postgres)", () => {
  const ALICE = "prsets-alice";
  const BOB = "prsets-bob";
  const PREFERENCES = { weightUnit: "kg", distanceUnit: "km" };

  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ALICE);
    await seedUser(BOB);
    const { id: older } = await seedWorkoutLog(ALICE, "2026-05-01");
    const { id: walk } = await seedWorkoutLog(ALICE, "2026-05-02", { countsAsTraining: false });
    const { id: foreign } = await seedWorkoutLog(BOB, "2026-05-01");
    await db.insert(exerciseSets).values([
      {
        workoutLogId: older,
        exerciseName: "back_squat",
        category: "strength",
        reps: 5,
        weight: 100,
        weightUnit: "kg",
      },
      {
        workoutLogId: older,
        exerciseName: "deadlift",
        category: "strength",
        reps: 5,
        weight: 140,
        weightUnit: "kg",
      },
      {
        workoutLogId: older,
        exerciseName: "custom",
        customLabel: "Sled Drag",
        category: "functional",
        reps: 1,
        weight: 50,
        weightUnit: "kg",
      },
      {
        workoutLogId: older,
        exerciseName: "custom",
        customLabel: "Tyre Flip",
        category: "functional",
        reps: 1,
        weight: 90,
        weightUnit: "kg",
      },
      {
        workoutLogId: walk,
        exerciseName: "back_squat",
        category: "strength",
        reps: 1,
        weight: 200,
        weightUnit: "kg",
      },
      {
        workoutLogId: foreign,
        exerciseName: "back_squat",
        category: "strength",
        reps: 1,
        weight: 300,
        weightUnit: "kg",
      },
    ]);
  });

  afterAll(resetIntegrationDb);

  it("returns only the named exercises, still scoped to the athlete's training sessions", async () => {
    const sets = await storage.analytics.getExerciseSetsForPersonalRecords(
      ALICE,
      undefined,
      undefined,
      {
        onlyTraining: true,
        exerciseNames: ["back_squat"],
      },
    );

    expect(sets.map((set) => [set.exerciseName, set.weight])).toEqual([["back_squat", 100]]);
  });

  it("celebrates the same records as the whole history", async () => {
    const created = await seedWorkoutLog(ALICE, "2026-05-10");
    const createdSets = await db
      .insert(exerciseSets)
      .values([
        {
          workoutLogId: created.id,
          exerciseName: "back_squat",
          category: "strength",
          reps: 5,
          weight: 110,
          weightUnit: "kg",
        },
        {
          workoutLogId: created.id,
          exerciseName: "custom",
          customLabel: "Sled Drag",
          category: "functional",
          reps: 1,
          weight: 60,
          weightUnit: "kg",
        },
        // A first attempt: no history, so nothing to beat either way.
        {
          workoutLogId: created.id,
          exerciseName: "bench_press",
          category: "strength",
          reps: 5,
          weight: 80,
          weightUnit: "kg",
        },
      ])
      .returning();
    const workout = { ...created, exerciseSets: createdSets };
    const achievementsFrom = async (exerciseNames?: string[]) => {
      const sets = await storage.analytics.getExerciseSetsForPersonalRecords(
        ALICE,
        undefined,
        undefined,
        {
          onlyTraining: true,
          exerciseNames,
        },
      );
      const prior = sets.filter((set) => set.workoutLogId !== created.id);
      return findPersonalRecordAchievements(prior, workout, PREFERENCES);
    };

    const narrowed = await achievementsFrom(["back_squat", "custom", "bench_press"]);

    expect(narrowed).toEqual(await achievementsFrom());
    expect(new Set(narrowed.map((record) => record.exerciseKey))).toEqual(
      new Set(["back_squat", "custom:Sled Drag"]),
    );
  });
});
