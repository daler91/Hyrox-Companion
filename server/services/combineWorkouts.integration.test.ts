import {
  exerciseSets,
  planDays,
  recycleBinItems,
  trainingPlans,
  workoutLogs,
  workoutStructureBlocks,
} from "@shared/schema";
import { minutes } from "@shared/units";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../db";
import {
  resetIntegrationDb,
  seedExerciseSet,
  seedUser,
  seedWorkoutLog,
} from "../storage/__tests__/integrationDb";
import { combineWorkouts } from "./combineWorkouts";
import { calculateTrainingLoad } from "./trainingLoadService";

/**
 * Combining workouts against real Postgres. Combining a typed 50-minute run
 * with its own Strava import gave a 100-minute run with the import's set
 * beside the athlete's, and without its distance or heart rate.
 */
describe("combineWorkouts (real Postgres)", () => {
  const ALICE = "combine-alice";
  const DATE = "2026-05-01";
  const MERGED = { date: DATE, focus: "Easy run", mainWorkout: "10 km easy" };

  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ALICE);
  });

  afterAll(async () => {
    await resetIntegrationDb();
  });

  async function seedDay(dayName: string, exerciseName: string) {
    const [plan] = await db
      .insert(trainingPlans)
      .values({ userId: ALICE, name: `Plan ${dayName}`, totalWeeks: 1 })
      .returning();
    const [day] = await db
      .insert(planDays)
      .values({
        planId: plan.id,
        weekNumber: 1,
        dayName,
        focus: "Session",
        mainWorkout: exerciseName,
        scheduledDate: DATE,
        status: "completed",
      })
      .returning();
    await seedExerciseSet({ planDayId: day.id, exerciseName, category: "running", setNumber: 1 });
    return day;
  }

  async function seedImport(focus = "Run") {
    const log = await seedWorkoutLog(ALICE, DATE, {
      source: "strava",
      stravaActivityId: `strava-${focus}`,
      focus,
      mainWorkout: focus,
      duration: minutes(50),
      calories: 610,
      distanceMeters: 10_000,
      avgHeartrate: 152,
      maxHeartrate: 170,
    });
    await seedExerciseSet({
      workoutLogId: log.id,
      exerciseName: "easy_run",
      category: "running",
      setNumber: 1,
      distance: 10,
    });
    return log;
  }

  async function seedBlock(workoutLogId: string, instructions: string) {
    const [block] = await db
      .insert(workoutStructureBlocks)
      .values({ workoutLogId, sectionType: "main", formatType: "rounds", rounds: 3, instructions })
      .returning();
    return block;
  }

  const setsOf = (workoutLogId: string) =>
    db
      .select()
      .from(exerciseSets)
      .where(eq(exerciseSets.workoutLogId, workoutLogId))
      .orderBy(exerciseSets.sortOrder);

  it("counts a session recorded twice once, with the effort and heart rate of both", async () => {
    const day = await seedDay("Friday", "easy_run");
    const typed = await seedWorkoutLog(ALICE, DATE, {
      ...MERGED,
      duration: minutes(50),
      rpe: 6,
      planDayId: day.id,
      plannedSetCount: 1,
    });
    const typedSet = await seedExerciseSet({
      workoutLogId: typed.id,
      exerciseName: "easy_run",
      category: "running",
      setNumber: 1,
      distance: 10,
    });
    const recording = await seedImport();

    const merged = await combineWorkouts({
      userId: ALICE,
      newWorkout: { ...MERGED, planDayId: day.id },
      deleteWorkoutIds: [recording.id, typed.id],
      sameSession: true,
    });

    expect(merged).toMatchObject({
      duration: 50,
      calories: 610,
      distanceMeters: 10_000,
      avgHeartrate: 152,
      maxHeartrate: 170,
      rpe: 6,
      planDayId: day.id,
      plannedSetCount: 1,
      actualSetCount: 1,
      compliancePct: 100,
    });
    expect((await setsOf(merged.id)).map((set) => set.id)).toEqual([typedSet.id]);
    const logs = await db.select().from(workoutLogs).where(eq(workoutLogs.userId, ALICE));
    expect(logs.map((log) => log.id)).toEqual([merged.id]);
    // The recording, with the set that wasn't kept, can still be put back.
    const binned = await db.select().from(recycleBinItems).where(eq(recycleBinItems.userId, ALICE));
    expect(binned.map((item) => item.entityId)).toEqual([recording.id]);
  });

  // The combined log is the athlete's own and keeps no recording, so its power
  // is only scored if its set or title still says it was a ride.
  it("still scores a ride combined with its recording by its power", async () => {
    const typed = await seedWorkoutLog(ALICE, DATE, {
      focus: "Morning session",
      mainWorkout: "Steady hour",
      duration: minutes(60),
    });
    const recording = await seedWorkoutLog(ALICE, DATE, {
      source: "strava",
      stravaActivityId: "strava-ride",
      focus: "Ride",
      mainWorkout: "Morning Ride",
      duration: minutes(60),
      avgWatts: 200,
    });
    await seedExerciseSet({
      workoutLogId: recording.id,
      exerciseName: "cycling",
      category: "conditioning",
      setNumber: 1,
      distance: 30,
    });

    const merged = await combineWorkouts({
      userId: ALICE,
      newWorkout: { date: DATE, focus: "Morning session", mainWorkout: "Steady hour" },
      deleteWorkoutIds: [typed.id, recording.id],
      sameSession: true,
    });

    const sets = (await setsOf(merged.id)).map((set) => ({ ...set, workoutLogId: merged.id }));
    const load = calculateTrainingLoad([merged], sets, [], {
      currentDate: DATE,
      athlete: { ftp: 250 },
    });
    expect(load.dailyLoads.find((day) => day.date === DATE)?.tss).toBeCloseTo(64, 0);
  });

  it("puts a second typed copy of the session in the recycle bin with its sets", async () => {
    const first = await seedWorkoutLog(ALICE, DATE, MERGED);
    const copy = await seedWorkoutLog(ALICE, DATE, MERGED);
    for (const workoutLogId of [first.id, copy.id]) {
      await seedExerciseSet({
        workoutLogId,
        exerciseName: "back_squat",
        category: "strength",
        setNumber: 1,
      });
    }

    const merged = await combineWorkouts({
      userId: ALICE,
      newWorkout: MERGED,
      deleteWorkoutIds: [first.id, copy.id],
      sameSession: true,
    });

    expect(await setsOf(merged.id)).toHaveLength(1);
    const [binned] = await db
      .select()
      .from(recycleBinItems)
      .where(eq(recycleBinItems.userId, ALICE));
    expect(binned.entityId).toBe(copy.id);
  });

  it("adds up the parts of one workout and keeps their structure in order", async () => {
    const run = await seedImport();
    const lift = await seedWorkoutLog(ALICE, DATE, {
      focus: "Lift",
      mainWorkout: "Squats",
      duration: minutes(40),
      rpe: 8,
    });
    const liftBlock = await seedBlock(lift.id, "3 rounds squats");
    const runBlock = await seedBlock(run.id, "Cool down");
    await seedExerciseSet({
      workoutLogId: lift.id,
      exerciseName: "back_squat",
      category: "strength",
      setNumber: 1,
      blockId: liftBlock.id,
      stepNumber: 1,
    });
    await db
      .update(workoutLogs)
      .set({ startedAt: new Date(`${DATE}T06:00:00Z`) })
      .where(eq(workoutLogs.id, run.id));

    const merged = await combineWorkouts({
      userId: ALICE,
      newWorkout: { ...MERGED, focus: "Run + Lift" },
      deleteWorkoutIds: [run.id, lift.id],
    });

    expect(merged).toMatchObject({ duration: 90, calories: 610, rpe: 8, avgHeartrate: 152 });
    expect(merged.distanceMeters).toBeNull();
    const sets = await setsOf(merged.id);
    expect(sets.map((set) => [set.exerciseName, set.blockId])).toEqual([
      ["easy_run", null],
      ["back_squat", liftBlock.id],
    ]);
    const blocks = await db
      .select()
      .from(workoutStructureBlocks)
      .where(eq(workoutStructureBlocks.workoutLogId, merged.id))
      .orderBy(workoutStructureBlocks.sortOrder);
    expect(blocks.map((block) => block.id)).toEqual([runBlock.id, liftBlock.id]);
  });

  it("keeps the figures the client sends", async () => {
    const run = await seedImport();
    const ride = await seedImport("Ride");

    const merged = await combineWorkouts({
      userId: ALICE,
      newWorkout: { ...MERGED, duration: minutes(75), calories: null },
      deleteWorkoutIds: [run.id, ride.id],
    });

    expect(merged).toMatchObject({ duration: 75, calories: null });
  });

  it("leaves a day completed when another workout is still on it", async () => {
    const kept = await seedDay("Friday", "easy_run");
    const other = await seedDay("Saturday", "tempo_run");
    const empty = await seedDay("Sunday", "long_run");
    const first = await seedWorkoutLog(ALICE, DATE, { planDayId: kept.id });
    const second = await seedWorkoutLog(ALICE, DATE, { planDayId: other.id });
    const third = await seedWorkoutLog(ALICE, DATE, { planDayId: empty.id });
    await seedWorkoutLog(ALICE, DATE, { planDayId: other.id });

    await combineWorkouts({
      userId: ALICE,
      newWorkout: { ...MERGED, planDayId: kept.id },
      deleteWorkoutIds: [first.id, second.id, third.id],
      skipPlanDayIds: [other.id, empty.id],
    });

    const statusOf = async (id: string) =>
      (await db.select().from(planDays).where(eq(planDays.id, id)))[0].status;
    expect(await statusOf(kept.id)).toBe("completed");
    expect(await statusOf(other.id)).toBe("completed");
    expect(await statusOf(empty.id)).toBe("skipped");
  });
});
