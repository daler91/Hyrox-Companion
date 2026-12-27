/**
 * Integration test: a plan's rest days are rows like any other, nobody ticks
 * one off, and the nightly sweep marks it missed. No count of sessions may
 * take one for a session: a week with all five sessions done was emailed as
 * "5 of 7 planned sessions", "You missed 2 sessions this week" and 71%, and
 * the rest day's meals were planned around an hour's training.
 *
 * Requires a real Postgres (DATABASE_URL). Excluded from the default unit run;
 * picked up by the integration config.
 */
import { planDays, trainingPlans, users } from "@shared/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "../../db";
import { storage } from "../index";

const ATHLETE = "rest-day-counts-user";
const MONDAY = "2026-06-08";
const SUNDAY = "2026-06-14";
const REST = { focus: "Rest", mainWorkout: "Complete rest or light walk" };

async function removeAthlete(): Promise<void> {
  await db.delete(trainingPlans).where(eq(trainingPlans.userId, ATHLETE));
  await db.delete(users).where(eq(users.id, ATHLETE));
}

describe("rest days are never counted as sessions", () => {
  beforeAll(async () => {
    await removeAthlete();
    await db.insert(users).values({ id: ATHLETE, email: "rest-day-counts@example.com", userTimezone: "UTC" });
    const [plan] = await db
      .insert(trainingPlans)
      .values({ userId: ATHLETE, name: "Block", totalWeeks: 1 })
      .returning();
    const day = { planId: plan.id, weekNumber: 1, dayName: "Monday" };
    await db.insert(planDays).values([
      ...[8, 9, 10, 12, 13].map((date) => ({
        ...day,
        focus: "Easy Run",
        mainWorkout: "8 km easy",
        scheduledDate: `2026-06-${String(date).padStart(2, "0")}`,
        status: "completed",
      })),
      { ...day, ...REST, scheduledDate: "2026-06-11", status: "missed" },
      { ...day, ...REST, scheduledDate: SUNDAY, status: "planned" },
      // Next week: a rest day and a session on the same date.
      { ...day, ...REST, scheduledDate: "2026-06-15", status: "planned" },
      {
        ...day,
        focus: "Long Run",
        mainWorkout: "16 km",
        scheduledDate: "2026-06-15",
        status: "planned",
        expectedDurationMin: 95,
      },
    ]);
  });

  afterAll(async () => {
    await removeAthlete();
  });

  it("in the weekly email", async () => {
    expect(await storage.analytics.getWeeklyStats(ATHLETE, MONDAY, SUNDAY)).toMatchObject({
      planCompletedCount: 5,
      missedCount: 0,
      plannedCount: 0,
      skippedCount: 0,
    });
  });

  it("in the sessions adherence divides by", async () => {
    expect(await storage.analytics.getDueSessionCount(ATHLETE, MONDAY, SUNDAY, SUNDAY)).toBe(5);
  });

  it("in the sessions a day's meals are planned around", async () => {
    expect(await storage.analytics.getPlannedDaysForDate(ATHLETE, SUNDAY)).toEqual([]);
    expect(await storage.analytics.getPlannedDaysForDate(ATHLETE, "2026-06-15")).toEqual([
      {
        planDayId: expect.any(String),
        focus: "Long Run",
        expectedDurationMin: 95,
        expectedRpe: null,
        plannedTimeOfDayMin: null,
      },
    ]);
  });

  // The timeline shows the race in the stored session's place, so the meals are
  // not planned around the session it replaced.
  it("but a race on one is", async () => {
    await db
      .update(trainingPlans)
      .set({ raceDate: SUNDAY })
      .where(eq(trainingPlans.userId, ATHLETE));

    expect(await storage.analytics.getPlannedDaysForDate(ATHLETE, SUNDAY)).toMatchObject([
      { planDayId: null, expectedDurationMin: null },
    ]);
    // And the day after it is for recovery, whatever long run was planned.
    expect(await storage.analytics.getPlannedDaysForDate(ATHLETE, "2026-06-15")).toEqual([]);
  });
});
