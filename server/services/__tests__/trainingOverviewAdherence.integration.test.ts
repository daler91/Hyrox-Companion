import { planDays, timelineAnnotations, trainingPlans, users } from "@shared/schema";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../../db";
import { storage } from "../../storage";
import {
  resetIntegrationDb,
  seedUser,
  seedWorkoutLog,
} from "../../storage/__tests__/integrationDb";
import { assembleTrainingOverview } from "../trainingOverviewLoader";

/**
 * "All time" adherence against the REAL schema. The athlete did the first four
 * sessions of a seven-session block in full, then stopped logging while the
 * plan ran on. With no range selected the window used to end at the last log,
 * so the three sessions missed after it were never due and the athlete read
 * 100%; the true figure is 400 / 7 ≈ 57%, which is what the ranged view
 * already showed (C37, CODEBASE_ANALYSIS_2026-10-03).
 */
describe("assembleTrainingOverview all-time adherence (real Postgres)", () => {
  const ALICE = "overview-adherence-alice";
  let planId: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 23:30 UTC on the 29th is already the 30th in Sydney, the athlete's today.
    vi.setSystemTime(new Date("2026-06-29T23:30:00Z"));
    await resetIntegrationDb();
    await seedUser(ALICE);
    await db.update(users).set({ userTimezone: "Australia/Sydney" }).where(eq(users.id, ALICE));

    const [plan] = await db
      .insert(trainingPlans)
      .values({
        userId: ALICE,
        name: "Block",
        totalWeeks: 3,
        startDate: "2026-06-01",
        endDate: "2026-06-21",
      })
      .returning();
    planId = plan.id;
    const day = (scheduledDate: string, status: string) => ({
      planId: plan.id,
      weekNumber: 1,
      dayName: "Monday",
      focus: "Strength",
      mainWorkout: "Squats",
      scheduledDate,
      status,
    });
    const done = await db
      .insert(planDays)
      .values([
        day("2026-06-01", "completed"),
        day("2026-06-03", "completed"),
        day("2026-06-05", "completed"),
        day("2026-06-08", "completed"),
      ])
      .returning();
    // The sessions after the last log: two the nightly sweep marked missed and
    // one, long past, it has not reached yet.
    await db
      .insert(planDays)
      .values([
        day("2026-06-10", "missed"),
        day("2026-06-12", "missed"),
        day("2026-06-15", "planned"),
      ]);
    for (const planDay of done) {
      await seedWorkoutLog(ALICE, planDay.scheduledDate!, {
        planDayId: planDay.id,
        planId: plan.id,
        compliancePct: 100,
      });
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await resetIntegrationDb();
  });

  it("counts the sessions missed after the last log, up to the athlete's today", async () => {
    const dueCount = vi.spyOn(storage.analytics, "getDueSessionCount");

    const overview = await assembleTrainingOverview(ALICE);

    expect(overview.currentStats.avgCompliancePct).toBe(57);
    // From the first log to Sydney's today, not to the last log (06-08) nor
    // to the server's UTC date.
    expect(dueCount).toHaveBeenCalledWith(ALICE, "2026-06-01", "2026-06-30", expect.any(String));
    dueCount.mockRestore();
  });

  it("agrees with the ranged view over the same days", async () => {
    const ranged = await assembleTrainingOverview(ALICE, "2026-06-01", "2026-06-30");

    expect(ranged.currentStats.avgCompliancePct).toBe(57);
  });

  // A range on screen says nothing about a streak that runs up to today: seen
  // through "last 7 days" a 12-day streak read 7.
  it("shows the whole current streak whatever range is selected", async () => {
    for (let day = 19; day <= 30; day += 1) await seedWorkoutLog(ALICE, `2026-06-${day}`);
    // A synced walk the day before is not training, so it extends nothing.
    await seedWorkoutLog(ALICE, "2026-06-18", { countsAsTraining: false });

    const lastWeek = await assembleTrainingOverview(ALICE, "2026-06-24", "2026-06-30");
    const allTime = await assembleTrainingOverview(ALICE);

    expect(lastWeek.currentStreak).toBe(12);
    expect(allTime.currentStreak).toBe(12);
  });

  // The due count goes by the plan day, so the logs must too. A log assigned to
  // a day keeps its own title: "Easy Run" on the rest day made up for a missed
  // session, and a session logged as "Recovery" was not counted as done.
  it("tells rest days by the plan day, not by the title of the log on it", async () => {
    const planDay = { planId, weekNumber: 1, dayName: "Sunday", status: "completed" };
    const [rest, session] = await db
      .insert(planDays)
      .values([
        { ...planDay, focus: "Rest", mainWorkout: "Rest day", scheduledDate: "2026-06-07" },
        { ...planDay, focus: "Easy Run", mainWorkout: "6 km easy", scheduledDate: "2026-06-09" },
      ])
      .returning();
    await seedWorkoutLog(ALICE, "2026-06-07", { planDayId: rest.id, planId, focus: "Easy Run" });

    // Four of the now eight sessions due: the run on the rest day is not a fifth.
    const withRestDay = await assembleTrainingOverview(ALICE, "2026-06-01", "2026-06-30");
    expect(withRestDay.currentStats.avgCompliancePct).toBe(50);

    await seedWorkoutLog(ALICE, "2026-06-09", { planDayId: session.id, planId, focus: "Recovery" });
    const withSession = await assembleTrainingOverview(ALICE, "2026-06-01", "2026-06-30");
    expect(withSession.currentStats.avgCompliancePct).toBe(63);

    // The same days as the previous window of the month after.
    const nextMonth = await assembleTrainingOverview(ALICE, "2026-07-01", "2026-07-30");
    expect(nextMonth.previousStats?.avgCompliancePct).toBe(63);
  });

  // The sessions due and the ones done are the same plan days. Picked by the
  // log's date, a session done early or during an absence made up for a missed
  // one, and one done late was never done.
  describe("goes by the day a session was planned for", () => {
    const doneSession = async (scheduledDate: string, loggedOn: string) => {
      const [planDay] = await db
        .insert(planDays)
        .values({
          planId,
          weekNumber: 1,
          dayName: "Monday",
          focus: "Easy Run",
          mainWorkout: "6 km easy",
          scheduledDate,
          status: "completed",
        })
        .returning();
      await seedWorkoutLog(ALICE, loggedOn, { planDayId: planDay.id, planId, compliancePct: 100 });
    };
    const adherence = async (from?: string, to?: string) =>
      (await assembleTrainingOverview(ALICE, from, to)).currentStats.avgCompliancePct;

    it("leaves tomorrow's session, done today, out until tomorrow", async () => {
      await doneSession("2026-07-01", "2026-06-30");

      expect(await adherence()).toBe(57);
      vi.setSystemTime(new Date("2026-07-01T12:00:00Z"));
      // Five of eight.
      expect(await adherence()).toBe(63);
    });

    it("counts a session done after the range in the range it was planned for", async () => {
      await doneSession("2026-06-14", "2026-06-16");

      // Five of the seven due by the 14th.
      expect(await adherence("2026-06-01", "2026-06-14")).toBe(71);
    });

    it("leaves out a session done during a declared absence", async () => {
      await db.insert(timelineAnnotations).values({
        userId: ALICE,
        type: "travel",
        startDate: "2026-06-08",
        endDate: "2026-06-08",
      });

      // Three of the six left: the one done while away makes up for no miss.
      expect(await adherence()).toBe(50);
    });
  });
});
