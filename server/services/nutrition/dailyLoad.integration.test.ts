import { addDaysToISODate, toIsoDateUtc } from "@shared/dateUtils";
import { planDays, trainingPlans, workoutLogs } from "@shared/schema";
import { minutes } from "@shared/units";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../db";
import { storage } from "../../storage";
import { resetIntegrationDb, seedUser } from "../../storage/__tests__/integrationDb";
import { fetchFuelledLoads, fetchTrainingLoadWindows } from "./dailyLoad";

/**
 * Against the real schema: which sessions count as still to be done, and that a
 * log takes its planned session's place in the load the day is fuelled for.
 */

const ATHLETE = "fuelled-load-athlete";
const TODAY = toIsoDateUtc(new Date());
const YESTERDAY = addDaysToISODate(TODAY, -1);
const IN_TEN_DAYS = addDaysToISODate(TODAY, 10);

describe("the load a day is fuelled for (integration)", () => {
  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ATHLETE);
    const [plan] = await db
      .insert(trainingPlans)
      .values({ userId: ATHLETE, name: "Plan", totalWeeks: 4 })
      .returning();
    const day = (scheduledDate: string) => ({
      planId: plan.id,
      weekNumber: 1,
      dayName: "Monday",
      focus: "Intervals",
      mainWorkout: "6 x 800 m",
      scheduledDate,
      // 60 x (0.6 + 0.8² x 2) = 112.8.
      expectedDurationMin: 60,
      expectedRpe: 8,
    });
    await db.insert(planDays).values([day(YESTERDAY), day(TODAY), day(IN_TEN_DAYS)]);
  });

  afterAll(async () => {
    await resetIntegrationDb();
  });

  const loadsByDate = async () => {
    const loads = await fetchFuelledLoads(ATHLETE, YESTERDAY, IN_TEN_DAYS);
    const windows = await fetchTrainingLoadWindows(ATHLETE, [YESTERDAY, TODAY, IN_TEN_DAYS], {
      includeFuture: true,
    });
    const alone = new Map(loads.map((load) => [load.date, load.utss]));
    for (const [date, window] of windows) expect(window.dayUtss).toBe(alone.get(date) ?? 0);
    return alone;
  };

  it("counts the open sessions of today and later, not one that was not done", async () => {
    const loads = await loadsByDate();
    expect(loads.get(YESTERDAY) ?? 0).toBe(0);
    expect(loads.get(TODAY)).toBe(112.8);
    expect(loads.get(IN_TEN_DAYS)).toBe(112.8);
  });

  it("goes by the log once the session is done, and by nothing once it is skipped", async () => {
    const [done] = await db
      .update(planDays)
      .set({ status: "completed" })
      .where(eq(planDays.scheduledDate, TODAY))
      .returning();
    await db.insert(workoutLogs).values({
      userId: ATHLETE,
      planDayId: done.id,
      date: TODAY,
      focus: "Intervals",
      mainWorkout: "Cut short",
      duration: minutes(20),
      rpe: 5,
    });
    await db
      .update(planDays)
      .set({ status: "skipped" })
      .where(eq(planDays.scheduledDate, IN_TEN_DAYS));

    const loads = await loadsByDate();
    expect(loads.get(TODAY)).toBeGreaterThan(0);
    expect(loads.get(TODAY)).toBeLessThan(40);
    expect(loads.get(IN_TEN_DAYS) ?? 0).toBe(0);
  });

  // The day holds 60 min of intervals (112.8). Only the run could be them, so the
  // lifting is not held against them, though all three are on the same day.
  it("holds an unlinked recording against the session it could be, and no other", async () => {
    const recording = (focus: string, min: number) => ({
      userId: ATHLETE,
      date: TODAY,
      source: "strava",
      focus,
      mainWorkout: "Recorded",
      duration: minutes(min),
      rpe: 5,
    });
    await db.insert(workoutLogs).values(recording("WeightTraining", 40));
    const lifted = (await loadsByDate()).get(TODAY) ?? 0;
    expect(lifted).toBeGreaterThan(112.8);

    await db.insert(workoutLogs).values(recording("Run", 20));
    expect((await loadsByDate()).get(TODAY)).toBeCloseTo(lifted, 1);
  });

  // The day before a big session is told to eat more. Logging the session took
  // that back afterwards, and skipping or missing it did the same.
  it.each(["planned", "completed", "skipped", "missed"])(
    "keeps what a past day was pre-loaded for once that session is %s",
    async (status) => {
      const aheadOfYesterday = async () => {
        const days = await fetchTrainingLoadWindows(ATHLETE, [YESTERDAY], { includeFuture: true });
        return days.get(YESTERDAY)?.upcoming;
      };
      expect(await aheadOfYesterday()).toEqual([{ daysAhead: 1, plannedUtss: 112.8 }]);

      const [day] = await db
        .update(planDays)
        .set({ status })
        .where(eq(planDays.scheduledDate, TODAY))
        .returning();
      if (status === "completed") {
        await db.insert(workoutLogs).values({
          userId: ATHLETE,
          planDayId: day.id,
          date: TODAY,
          focus: "Intervals",
          mainWorkout: "Cut short",
          duration: minutes(20),
          rpe: 5,
        });
      }
      expect(await aheadOfYesterday()).toEqual([{ daysAhead: 1, plannedUtss: 112.8 }]);
    },
  );

  it("reads another athlete's plan for none of it", async () => {
    await seedUser("someone-else");
    expect(
      await storage.timeline.getPlannedDaysBetween("someone-else", YESTERDAY, IN_TEN_DAYS),
    ).toEqual([]);
    const mine = await storage.timeline.getPlannedDaysBetween(ATHLETE, YESTERDAY, TODAY);
    expect(mine.map((day) => day.date)).toEqual([YESTERDAY, TODAY]);
  });

  it("reads the plan only up to the day asked for", async () => {
    const days = await storage.timeline.getUpcomingPlannedDays(ATHLETE, undefined, TODAY);
    expect(days.map((day) => day.date)).toEqual([TODAY]);
    expect(await storage.timeline.getUpcomingPlannedDays(ATHLETE, 5)).toHaveLength(2);
  });
});
