import {
  exerciseSets,
  planDays,
  type StravaActivitySummary,
  trainingPlans,
  workoutLogs,
} from "@shared/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../db";
import { resetIntegrationDb, seedUser } from "../storage/__tests__/integrationDb";
import { mapStravaActivityToWorkout } from "./stravaMapper";
import { reconcileStravaActivities, type StravaImportItem } from "./stravaReconciler";

/**
 * Against the real schema: the plan day carries no duration of its own, as most
 * do, so what tells the warm-up jog from the session is its exercise table. The
 * jog used to be a perfect match for any run day: it completed the day, and the
 * session itself was imported beside it as an unplanned workout.
 */

const ATHLETE = "reconciler-warmup-athlete";
const DATE = "2026-06-03";
const silentLog = { info: vi.fn(), warn: vi.fn() };

function run(id: number, name: string, minutes: number, distance: number): StravaImportItem {
  const activity: StravaActivitySummary = {
    id,
    name,
    type: "Run",
    sport_type: "Run",
    start_date: `${DATE}T17:30:00Z`,
    start_date_local: `${DATE}T18:30:00Z`,
    distance,
    moving_time: minutes * 60,
    elapsed_time: minutes * 60,
    total_elevation_gain: 5,
    average_speed: distance / (minutes * 60),
    max_speed: 5,
  };
  return { activity, row: mapStravaActivityToWorkout(activity, ATHLETE, "km") };
}

const sync = async (items: StravaImportItem[]) =>
  await reconcileStravaActivities(ATHLETE, items, silentLog, {
    preferences: { weightUnit: "kg", distanceUnit: "km" },
  });

describe("a warm-up jog on an interval day (integration)", () => {
  let planDayId: string;

  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ATHLETE);
    const [plan] = await db
      .insert(trainingPlans)
      .values({ userId: ATHLETE, name: "Plan", totalWeeks: 1 })
      .returning();
    const [day] = await db
      .insert(planDays)
      .values({
        planId: plan.id,
        weekNumber: 1,
        dayName: "Wednesday",
        focus: "Intervals",
        mainWorkout: "6 x 800m @ 5k pace",
        scheduledDate: DATE,
      })
      .returning();
    planDayId = day.id;
    await db.insert(exerciseSets).values(
      Array.from({ length: 6 }, (_, i) => ({
        planDayId,
        exerciseName: "interval_run",
        category: "running",
        setNumber: i + 1,
        distance: 800,
        distanceUnit: "m",
        sortOrder: i,
      })),
    );
  });

  afterAll(async () => {
    await resetIntegrationDb();
  });

  const loggedName = async () => {
    const logs = await db.select().from(workoutLogs).where(eq(workoutLogs.planDayId, planDayId));
    return logs.map((log) => log.stravaActivityId);
  };

  it("leaves the day open for the session, and only suggests the jog", async () => {
    const counts = await sync([run(1, "Warm-up", 10, 1600)]);
    expect(counts).toMatchObject({ completedPlanDays: 0, suggested: 1 });

    const [day] = await db.select().from(planDays).where(eq(planDays.id, planDayId));
    expect(day.status).toBe("planned");
    expect(await loggedName()).toEqual([]);

    // The session syncs later and completes the day the jog left open.
    expect(await sync([run(2, "Intervals", 45, 9000)])).toMatchObject({ completedPlanDays: 1 });
    expect(await loggedName()).toEqual(["2"]);
  });

  it("gives the day to the session when both sync together", async () => {
    const counts = await sync([run(1, "Warm-up", 10, 1600), run(2, "Intervals", 45, 9000)]);
    expect(counts).toMatchObject({ completedPlanDays: 1 });
    expect(await loggedName()).toEqual(["2"]);
  });
});
