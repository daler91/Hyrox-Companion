import { readFileSync } from "node:fs";

import { planDays, trainingPlans } from "@shared/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../db";
import { updatePlanDayStatus } from "../../services/planService";
import { assignWorkoutPlanDay } from "../../services/workoutService";
import { storage } from "../index";
import { resetIntegrationDb, seedUser, seedWorkoutLog } from "./integrationDb";

/**
 * A workout put on a day the athlete had skipped, against real Postgres. The
 * day kept its "skipped", so the timeline, which shows the workout, said done
 * while every count said skipped, and "Reopen workout" left it planned with
 * the workout still on it for the nightly sweep to mark missed.
 */
describe("a workout on a skipped plan day (real Postgres)", () => {
  const ALICE = "skipped-day-alice";
  const DATE = "2026-06-03";

  async function seedDay(values: Partial<typeof planDays.$inferInsert> = {}) {
    const [plan] = await db
      .insert(trainingPlans)
      .values({
        userId: ALICE,
        name: "Block",
        totalWeeks: 2,
        startDate: "2026-06-01",
        endDate: "2026-06-14",
      })
      .returning();
    const [day] = await db
      .insert(planDays)
      .values({
        planId: plan.id,
        weekNumber: 1,
        dayName: "Wednesday",
        focus: "Strength",
        mainWorkout: "5x5 Back Squat",
        scheduledDate: DATE,
        status: "skipped",
        skipReason: "ill",
        ...values,
      })
      .returning();
    return day;
  }

  async function stored(planDayId: string) {
    const [day] = await db
      .select({ status: planDays.status, skipReason: planDays.skipReason })
      .from(planDays)
      .where(eq(planDays.id, planDayId));
    return day;
  }

  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ALICE);
  });

  afterAll(async () => {
    await resetIntegrationDb();
  });

  it("completes the day and drops the reason for skipping it", async () => {
    const day = await seedDay();
    const log = await seedWorkoutLog(ALICE, DATE);

    await assignWorkoutPlanDay(log.id, day.id, ALICE);

    expect(await stored(day.id)).toEqual({ status: "completed", skipReason: null });
  });

  it("reopens to a planned day with no workout on it", async () => {
    const day = await seedDay();
    const log = await seedWorkoutLog(ALICE, DATE);
    await assignWorkoutPlanDay(log.id, day.id, ALICE);

    await updatePlanDayStatus(day.id, { status: "planned" }, ALICE);

    expect(await stored(day.id)).toEqual({ status: "planned", skipReason: null });
    expect(await storage.workouts.getWorkoutLog(log.id, ALICE)).toBeUndefined();
  });

  it("never marks a day missed that has a workout on it", async () => {
    const trained = await seedDay({ status: "planned", skipReason: null });
    const empty = await seedDay({ status: "planned", skipReason: null });
    await seedWorkoutLog(ALICE, DATE, { planDayId: trained.id });

    await storage.plans.markMissedPlanDays();

    expect(await stored(trained.id)).toMatchObject({ status: "planned" });
    expect(await stored(empty.id)).toMatchObject({ status: "missed" });
  });

  it("migration 0130 completes the days already stored that way, and only those", async () => {
    const trained = await seedDay();
    const skipped = await seedDay();
    await seedWorkoutLog(ALICE, DATE, { planDayId: trained.id });
    const heal = sql.raw(readFileSync("migrations/0130_skipped_days_with_a_log.sql", "utf8"));

    expect((await db.execute(heal)).rowCount).toBe(1);

    expect(await stored(trained.id)).toEqual({ status: "completed", skipReason: null });
    expect(await stored(skipped.id)).toEqual({ status: "skipped", skipReason: "ill" });
    expect((await db.execute(heal)).rowCount).toBe(0);
  });
});
