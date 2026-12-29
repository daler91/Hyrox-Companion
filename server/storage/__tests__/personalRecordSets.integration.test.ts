import { exerciseSets } from "@shared/schema";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../db";
import { calculatePersonalRecords } from "../../services/analyticsService";
import { findPersonalRecordAchievements } from "../../services/personalRecordAchievements";
import { listPersonalRecordsInRange } from "../../services/weeklyReviewService";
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

  describe("getExerciseSetsForRecordsInRange", () => {
    const WEEK = { from: "2026-05-04", to: "2026-05-10" };
    const recordSets = () =>
      storage.analytics.getExerciseSetsForRecordsInRange(ALICE, WEEK.from, WEEK.to, { onlyTraining: true });
    const squat = { exerciseName: "back_squat", category: "strength", reps: 5, weightUnit: "kg" };

    it("returns every date of the exercises logged in the range, and no others", async () => {
      const inWeek = await seedWorkoutLog(ALICE, WEEK.to);
      const later = await seedWorkoutLog(ALICE, "2026-05-20");
      const foreign = await seedWorkoutLog(BOB, WEEK.from);
      await db.insert(exerciseSets).values([
        { ...squat, workoutLogId: inWeek.id, weight: 110 },
        { ...squat, workoutLogId: later.id, weight: 120 },
        // Bob's deadlift that week must not bring Alice's deadlifts in.
        { ...squat, workoutLogId: foreign.id, exerciseName: "deadlift", weight: 200 },
      ]);

      const sets = await recordSets();

      expect(sets.map((set) => [set.exerciseName, set.date, set.weight])).toEqual([
        ["back_squat", "2026-05-20", 120],
        ["back_squat", WEEK.to, 110],
        ["back_squat", "2026-05-01", 100],
      ]);
    });

    it("reads nothing for a range with no logged sets", async () => {
      expect(await recordSets()).toEqual([]);
    });

    it("lists the same records for the range as the whole history", async () => {
      const inWeek = await seedWorkoutLog(ALICE, WEEK.from);
      await db.insert(exerciseSets).values([
        { ...squat, workoutLogId: inWeek.id, weight: 110 },
        // Short of the 140 kg from before the range, so not a record.
        { ...squat, workoutLogId: inWeek.id, exerciseName: "deadlift", weight: 130 },
        { ...squat, workoutLogId: inWeek.id, exerciseName: "custom", customLabel: "Sled Drag", weight: 60 },
        { ...squat, workoutLogId: inWeek.id, exerciseName: "bench_press", weight: 80 },
      ]);
      const recordsFrom = (sets: Awaited<ReturnType<typeof recordSets>>) =>
        listPersonalRecordsInRange(calculatePersonalRecords(sets), WEEK.from, WEEK.to);
      const wholeHistory = await storage.analytics.getExerciseSetsForPersonalRecords(ALICE, undefined, undefined, {
        onlyTraining: true,
      });

      const narrowed = recordsFrom(await recordSets());

      expect(narrowed).toEqual(recordsFrom(wholeHistory));
      expect(new Set(narrowed.map((record) => record.exerciseName))).toEqual(
        new Set(["back_squat", "bench_press", "custom:Sled Drag"]),
      );
    });
  });
});
