import { exerciseSets, type ParsedExercise, planDays, type StructureBlockInput, trainingPlans, workoutLogs } from "@shared/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../db";
import { createWorkoutRouteSchema } from "../../routes/workouts/shared";
import { resetIntegrationDb, seedExerciseSet, seedUser } from "../../storage/__tests__/integrationDb";
import { createWorkoutAndScheduleCoaching } from "./workouts";

/**
 * A14 (CODEBASE_ANALYSIS_2026-10-03), against real Postgres: create-path plan
 * linking (resolveActivePlanLinks / applyResolvedPlanLinks) is the only check
 * in front of the prescription copy, which reads by planDayId alone. Route
 * tests mock the use case and the other integration suites post plan-less
 * workouts, so a refactor that fell back to the client's planDayId would have
 * copied another athlete's prescribed sets into the caller's log with every
 * test green.
 */
describe("createWorkoutAndScheduleCoaching plan linking (real Postgres)", () => {
  const ALICE = "plan-link-alice";
  const BOB = "plan-link-bob";

  async function seedPlanWithDay(userId: string, scheduledDate: string) {
    const [plan] = await db
      .insert(trainingPlans)
      .values({ userId, name: "Block", totalWeeks: 2, startDate: "2026-06-01", endDate: "2026-06-14" })
      .returning();
    const [day] = await db
      .insert(planDays)
      .values({
        planId: plan.id,
        weekNumber: 1,
        dayName: "Wednesday",
        focus: "Strength",
        mainWorkout: "5x5 Back Squat",
        scheduledDate,
        status: "planned",
      })
      .returning();
    await seedExerciseSet({
      planDayId: day.id,
      exerciseName: "back_squat",
      category: "strength",
      setNumber: 1,
      reps: 5,
      weight: 100,
    });
    return { plan, day };
  }

  function setsOf(workoutLogId: string) {
    return db
      .select({ exerciseName: exerciseSets.exerciseName })
      .from(exerciseSets)
      .where(eq(exerciseSets.workoutLogId, workoutLogId));
  }

  async function statusOf(planDayId: string) {
    const [day] = await db.select({ status: planDays.status }).from(planDays).where(eq(planDays.id, planDayId));
    return day?.status;
  }

  async function seedDay(planId: string, values: Partial<typeof planDays.$inferInsert>) {
    const [day] = await db
      .insert(planDays)
      .values({
        planId,
        weekNumber: 1,
        dayName: "Wednesday",
        focus: "Threshold",
        mainWorkout: "3 x 10 min at threshold",
        scheduledDate: "2026-06-03",
        status: "planned",
        ...values,
      })
      .returning();
    return day;
  }

  const BENCH_SETS = [
    { exerciseName: "bench_press", category: "strength", sets: [{ setNumber: 1, reps: 5, weight: 80 }] },
  ] as unknown as ParsedExercise[];
  const BENCH = { date: "2026-06-03", focus: "Bench", mainWorkout: "Bench Press: 5 x 80kg" };

  /** A ten-minute burpee AMRAP, typed in the structure editor: blocks, and no exercises. */
  const AMRAP = createWorkoutRouteSchema.parse({
    date: "2026-06-03",
    focus: "Burpees",
    mainWorkout: "AMRAP 10",
    structureBlocks: [
      {
        id: "block-1",
        sectionType: "main",
        formatType: "amrap",
        sortOrder: 0,
        durationMinutes: 10,
        steps: [
          { stepNumber: 1, stepType: "work", exerciseName: "burpees", category: "conditioning", targetReps: 10 },
        ],
      },
    ],
  }).structureBlocks as StructureBlockInput[];

  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ALICE);
    await seedUser(BOB);
  });

  afterAll(async () => {
    await resetIntegrationDb();
  });

  it("drops another athlete's plan day and copies none of its prescription", async () => {
    const bobs = await seedPlanWithDay(BOB, "2026-06-03");

    const log = await createWorkoutAndScheduleCoaching(
      {
        date: "2026-06-03",
        focus: "Strength",
        mainWorkout: "Squats",
        planDayId: bobs.day.id,
        planId: bobs.plan.id,
      },
      undefined,
      ALICE,
    );

    expect(log).toEqual(expect.objectContaining({ userId: ALICE, planDayId: null, planId: null }));
    expect(await setsOf(log.id)).toEqual([]);
    expect(await statusOf(bobs.day.id)).toBe("planned");
  });

  it("links the caller's own plan day, copies its prescription and completes it", async () => {
    const own = await seedPlanWithDay(ALICE, "2026-06-03");

    const log = await createWorkoutAndScheduleCoaching(
      { date: "2026-06-03", focus: "Strength", mainWorkout: "5x5 Back Squat", planDayId: own.day.id },
      undefined,
      ALICE,
    );

    expect(log).toEqual(expect.objectContaining({ planDayId: own.day.id, planId: own.plan.id }));
    expect(await setsOf(log.id)).toEqual([{ exerciseName: "back_squat" }]);
    expect(await statusOf(own.day.id)).toBe("completed");
  });

  it("matches a standalone log to the caller's planned day on that date", async () => {
    const own = await seedPlanWithDay(ALICE, "2026-06-03");

    const log = await createWorkoutAndScheduleCoaching(
      { date: "2026-06-03", focus: "Strength", mainWorkout: "Squats" },
      undefined,
      ALICE,
    );

    expect(log).toEqual(expect.objectContaining({ planDayId: own.day.id, planId: own.plan.id }));
  });

  it("leaves the plan alone when the workout is another session than the day's", async () => {
    const { plan, day: squats } = await seedPlanWithDay(ALICE, "2026-06-04");
    const threshold = await seedDay(plan.id, {});
    const rest = await seedDay(plan.id, { focus: "Rest", mainWorkout: "Rest day", scheduledDate: "2026-06-05" });

    const onThreshold = await createWorkoutAndScheduleCoaching(BENCH, BENCH_SETS, ALICE);
    const onRest = await createWorkoutAndScheduleCoaching({ ...BENCH, date: "2026-06-05" }, BENCH_SETS, ALICE);

    // Still the plan's week, so it reads beside the plan's days.
    expect(onThreshold).toEqual(expect.objectContaining({ planDayId: null, planId: plan.id }));
    expect(onRest).toEqual(expect.objectContaining({ planDayId: null, planId: plan.id }));
    expect(await statusOf(threshold.id)).toBe("planned");
    expect(await statusOf(rest.id)).toBe("planned");
    expect(await statusOf(squats.id)).toBe("planned");
  });

  it("completes the day's session logged after the day was marked missed, never a skipped one", async () => {
    const { plan } = await seedPlanWithDay(ALICE, "2026-06-04");
    const missed = await seedDay(plan.id, { status: "missed" });
    const skipped = await seedDay(plan.id, { status: "skipped", scheduledDate: "2026-06-05" });
    const run = { focus: "Threshold", mainWorkout: "3 x 10 min" };

    const late = await createWorkoutAndScheduleCoaching({ ...run, date: "2026-06-03" }, undefined, ALICE);
    const beside = await createWorkoutAndScheduleCoaching({ ...run, date: "2026-06-05" }, undefined, ALICE);

    expect(late.planDayId).toBe(missed.id);
    expect(await statusOf(missed.id)).toBe("completed");
    expect(beside.planDayId).toBeNull();
    expect(await statusOf(skipped.id)).toBe("skipped");
  });

  it("keeps a workout out of the plan when the athlete said it isn't in it", async () => {
    const own = await seedPlanWithDay(ALICE, "2026-06-03");

    const log = await createWorkoutAndScheduleCoaching(
      { date: "2026-06-03", focus: "Strength", mainWorkout: "Squats", planDayId: null },
      undefined,
      ALICE,
    );

    expect(log).toEqual(expect.objectContaining({ planDayId: null, planId: null }));
    expect(await statusOf(own.day.id)).toBe("planned");
  });

  it("completes the race with the race, whatever the plan had written on its date", async () => {
    const { plan } = await seedPlanWithDay(ALICE, "2026-06-04");
    const underneath = await seedDay(plan.id, { focus: "Rest", mainWorkout: "Rest day" });
    await db.update(trainingPlans).set({ raceDate: "2026-06-03" }).where(eq(trainingPlans.id, plan.id));

    const race = await createWorkoutAndScheduleCoaching(
      { date: "2026-06-03", focus: "HYROX London", mainWorkout: "1:21:40" },
      undefined,
      ALICE,
    );

    expect(race.planDayId).toBe(underneath.id);
  });

  it("records what the structure editor was given, not the day's prescription beside it", async () => {
    const { day } = await seedPlanWithDay(ALICE, "2026-06-03");

    const log = await createWorkoutAndScheduleCoaching(
      { date: "2026-06-03", focus: "Burpees", mainWorkout: "AMRAP 10", planDayId: day.id },
      undefined,
      ALICE,
      AMRAP,
    );

    const stored = await setsOf(log.id);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.every((set) => set.exerciseName === "burpees")).toBe(true);
    // The caller gets the same rows, and none of the five planned squats count.
    expect(log.exerciseSets).toHaveLength(stored.length);
    const [saved] = await db.select().from(workoutLogs).where(eq(workoutLogs.id, log.id));
    expect(saved).toMatchObject({ plannedSetCount: 1, matchedSetCount: 0, compliancePct: 0 });
    expect(await statusOf(day.id)).toBe("completed");
  });

  it("ignores a client planId when no plan of the caller's covers the date", async () => {
    const bobs = await seedPlanWithDay(BOB, "2026-06-03");
    await seedPlanWithDay(ALICE, "2026-06-03");

    const log = await createWorkoutAndScheduleCoaching(
      { date: "2026-07-20", focus: "Run", mainWorkout: "Easy 5 km", planId: bobs.plan.id },
      undefined,
      ALICE,
    );

    expect(log).toEqual(expect.objectContaining({ planDayId: null, planId: null }));
  });
});
