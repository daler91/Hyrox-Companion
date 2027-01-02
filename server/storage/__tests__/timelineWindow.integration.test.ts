import { isUnplannedLog } from "@shared/planDayKind";
import { type DeviceActivitySnapshot, planDays, trainingPlans, workoutLogs } from "@shared/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../../db";
import { storage } from "../index";
import { resetIntegrationDb, seedExerciseSet, seedUser, seedWorkoutLog } from "./integrationDb";

/**
 * getTimeline against the REAL schema. The timeline is a three-source merge
 * (plan days, plan-linked logs, standalone logs) that is over-fetched per
 * source, merged, date-sorted, windowed and only THEN hydrated — the primary
 * loader behind every Timeline page load and every AI coach turn. The unit
 * tests pin the merge on a mocked db; this pins that the SQL actually returns
 * the right rows for the right athlete, in order, windowed, hydrated.
 */
describe("TimelineStorage.getTimeline (real Postgres)", () => {
  const ALICE = "timeline-alice";
  const BOB = "timeline-bob";

  let planId: string;
  let linkedPlanDayId: string;
  let wednesdayPlanDayId: string;
  let linkedLogId: string;
  let hydratedLogId: string;

  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ALICE);
    await seedUser(BOB);

    const [plan] = await db
      .insert(trainingPlans)
      .values({ userId: ALICE, name: "Alice's block", totalWeeks: 1, startDate: "2026-05-04", endDate: "2026-05-10" })
      .returning();
    const days = await db
      .insert(planDays)
      .values([
        { planId: plan.id, weekNumber: 1, dayName: "Monday", focus: "Strength", mainWorkout: "Squats", scheduledDate: "2026-05-04" },
        { planId: plan.id, weekNumber: 1, dayName: "Wednesday", focus: "Intervals", mainWorkout: "8x400m", scheduledDate: "2026-05-06" },
        { planId: plan.id, weekNumber: 1, dayName: "Friday", focus: "Sled", mainWorkout: "Sled push", scheduledDate: "2026-05-08" },
      ])
      .returning();
    planId = plan.id;
    linkedPlanDayId = days[0].id;
    wednesdayPlanDayId = days[1].id;

    // The Monday session was logged against its plan day.
    const linked = await seedWorkoutLog(ALICE, "2026-05-04", { planDayId: linkedPlanDayId, planId: plan.id });
    linkedLogId = linked.id;
    // Standalone sessions, one of them with structured sets to hydrate.
    await seedWorkoutLog(ALICE, "2026-05-01");
    await seedWorkoutLog(ALICE, "2026-05-05");
    const hydrated = await seedWorkoutLog(ALICE, "2026-05-07");
    hydratedLogId = hydrated.id;
    await seedExerciseSet({ workoutLogId: hydrated.id, exerciseName: "back_squat", category: "strength", setNumber: 1, reps: 5, weight: 100 });
    await seedExerciseSet({ workoutLogId: hydrated.id, exerciseName: "back_squat", category: "strength", setNumber: 2, reps: 5, weight: 105 });

    // Another athlete's session on the same day — must never surface for Alice.
    await seedWorkoutLog(BOB, "2026-05-07", { focus: "Bob's run", mainWorkout: "10k" });
  });

  afterAll(async () => {
    await resetIntegrationDb();
  });

  it("merges the three sources for ONE athlete, newest first, with a plan-linked log appearing once", async () => {
    const entries = await storage.timeline.getTimeline(ALICE);

    expect(entries.map((e) => e.date)).toEqual([
      "2026-05-08",
      "2026-05-07",
      "2026-05-06",
      "2026-05-05",
      "2026-05-04",
      "2026-05-01",
    ]);
    expect(entries.some((e) => e.focus === "Bob's run")).toBe(false);

    const monday = entries.filter((e) => e.date === "2026-05-04");
    expect(monday).toHaveLength(1);
    expect(monday[0]).toMatchObject({ type: "logged", workoutLogId: linkedLogId, planDayId: linkedPlanDayId });

    expect(entries.find((e) => e.date === "2026-05-08")).toMatchObject({ type: "planned" });
  });

  it("windows the merged, sorted list with limit/offset", async () => {
    const firstPage = await storage.timeline.getTimeline(ALICE, undefined, 2, 0);
    const secondPage = await storage.timeline.getTimeline(ALICE, undefined, 2, 2);
    const tail = await storage.timeline.getTimeline(ALICE, undefined, 10, 4);

    expect(firstPage.map((e) => e.date)).toEqual(["2026-05-08", "2026-05-07"]);
    expect(secondPage.map((e) => e.date)).toEqual(["2026-05-06", "2026-05-05"]);
    expect(tail.map((e) => e.date)).toEqual(["2026-05-04", "2026-05-01"]);
  });

  it("hydrates exercise sets onto the windowed entries", async () => {
    const [, hydratedEntry] = await storage.timeline.getTimeline(ALICE, undefined, 2, 0);

    expect(hydratedEntry).toMatchObject({ date: "2026-05-07", workoutLogId: hydratedLogId });
    expect(hydratedEntry.exerciseSets?.map((s) => s.weight)).toEqual([100, 105]);

    // The unbounded (export / email digest) call hydrates everything too.
    const all = await storage.timeline.getTimeline(ALICE);
    expect(all.find((e) => e.workoutLogId === hydratedLogId)?.exerciseSets).toHaveLength(2);
  });

  it("reads the device fields of the entries on the page from their snapshots", async () => {
    const snapshot = (name: string, sportType: string): DeviceActivitySnapshot => ({
      provider: "strava",
      raw: { name, sport_type: sportType, moving_time: 1800, elapsed_time: 1920 } as DeviceActivitySnapshot["raw"],
      filledColumns: [],
      linkedAt: "2026-05-10T08:00:00.000Z",
    });
    await db.update(workoutLogs).set({ deviceActivity: snapshot("Lunch Ride", "Ride") }).where(eq(workoutLogs.id, linkedLogId));
    await db.update(workoutLogs).set({ deviceActivity: snapshot("Morning Run", "Run") }).where(eq(workoutLogs.id, hydratedLogId));
    // An import from before the snapshot column: its focus is the sport type.
    const legacy = await seedWorkoutLog(ALICE, "2026-05-03", { source: "strava", focus: "Hike" });

    const { entries } = await storage.timeline.getTimelinePage(ALICE, { limit: 50 });
    const deviceFields = (logId: string) => {
      const entry = entries.find((e) => e.workoutLogId === logId);
      return [entry?.deviceActivityName, entry?.deviceSportType, entry?.stoppedSeconds];
    };

    expect(deviceFields(linkedLogId)).toEqual(["Lunch Ride", "Ride", 120]);
    expect(deviceFields(hydratedLogId)).toEqual(["Morning Run", "Run", 120]);
    expect(deviceFields(legacy.id)).toEqual([null, "Hike", null]);
    expect(entries.find((e) => e.date === "2026-05-05")).toMatchObject({ deviceActivityName: null, deviceSportType: null, stoppedSeconds: null });
  });

  it("pages the merge by date cursor, never splitting a day, and hydrates each page (P3)", async () => {
    // Every seeded date is in the past, so the today-anchored first page is
    // just the newest `limit` past entries.
    const first = await storage.timeline.getTimelinePage(ALICE, { limit: 2 });
    expect(first.entries.map((e) => e.date)).toEqual(["2026-05-08", "2026-05-07"]);
    expect(first.nextCursor).toBe("2026-05-07");
    expect(first.entries[1].exerciseSets?.map((s) => s.weight)).toEqual([100, 105]);

    const second = await storage.timeline.getTimelinePage(ALICE, { limit: 2, before: first.nextCursor! });
    expect(second.entries.map((e) => e.date)).toEqual(["2026-05-06", "2026-05-05"]);
    expect(second.nextCursor).toBe("2026-05-05");

    const tail = await storage.timeline.getTimelinePage(ALICE, { limit: 10, before: second.nextCursor! });
    expect(tail.entries.map((e) => e.date)).toEqual(["2026-05-04", "2026-05-01"]);
    expect(tail.nextCursor).toBeNull();

    // A page wide enough for the whole history reports no cursor at all.
    const everything = await storage.timeline.getTimelinePage(ALICE, { limit: 50 });
    expect(everything.entries).toHaveLength(6);
    expect(everything.nextCursor).toBeNull();
  });

  describe("pages a plan day by the date its entries are shown on (C43)", () => {
    // CODEBASE_ANALYSIS_2026-10-03: pages bounded plan days by their slot while
    // a completed card is dated by its log, so a card whose log sits on another
    // date than its slot was shown on two pages or on none.
    async function everyPage(limit: number) {
      const pages = [await storage.timeline.getTimelinePage(ALICE, { limit })];
      let cursor = pages[0].nextCursor;
      while (cursor !== null) {
        const page = await storage.timeline.getTimelinePage(ALICE, { limit, before: cursor });
        pages.push(page);
        cursor = page.nextCursor;
      }
      return pages.map((page) => page.entries);
    }

    function expectEachEntryOnce(pages: { id: string }[][], total: number) {
      const ids = pages.flat().map((entry) => entry.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(total);
    }

    it("shows a session logged after its slot once, on its log's page", async () => {
      // Wednesday's session done on Saturday: a page cut below Saturday used
      // to read Wednesday's day again and repeat the card.
      await seedWorkoutLog(ALICE, "2026-05-09", { planDayId: wednesdayPlanDayId, planId });

      const pages = await everyPage(2);

      expect(pages.map((page) => page.map((entry) => entry.date))).toEqual([
        ["2026-05-09", "2026-05-08"],
        ["2026-05-07", "2026-05-05"],
        ["2026-05-04", "2026-05-01"],
      ]);
      expectEachEntryOnce(pages, 6);
    });

    it("shows a session logged before its slot, on its log's page", async () => {
      // Friday's session dragged back to the 2nd: no page below Friday's slot
      // read its day, so the card was on none.
      const friday = (await storage.timeline.getTimeline(ALICE)).find(
        (entry) => entry.date === "2026-05-08",
      );
      const moved = await seedWorkoutLog(ALICE, "2026-05-02", { planDayId: friday!.planDayId, planId });

      const pages = await everyPage(2);

      expect(pages.map((page) => page.map((entry) => entry.date))).toEqual([
        ["2026-05-07", "2026-05-06"],
        ["2026-05-05", "2026-05-04"],
        ["2026-05-02", "2026-05-01"],
      ]);
      expect(pages[2][0]).toMatchObject({ workoutLogId: moved.id, planDayId: friday!.planDayId });
      expectEachEntryOnce(pages, 6);
    });

    it("shows a day's older second log on its own page (C16)", async () => {
      const older = await seedWorkoutLog(ALICE, "2026-05-02", { planDayId: wednesdayPlanDayId, planId });
      await seedWorkoutLog(ALICE, "2026-05-06", { planDayId: wednesdayPlanDayId, planId });

      const pages = await everyPage(2);

      expect(pages.map((page) => page.map((entry) => entry.date))).toEqual([
        ["2026-05-08", "2026-05-07"],
        ["2026-05-06", "2026-05-05"],
        ["2026-05-04", "2026-05-02"],
        ["2026-05-01"],
      ]);
      expect(pages[2][1]).toMatchObject({ workoutLogId: older.id });
      expectEachEntryOnce(pages, 7);
    });
  });

  it("shows every log linked to one plan day, the newest in the day's own slot (C16)", async () => {
    // A morning run logged against Wednesday, then an evening session the
    // athlete also picked Wednesday for, "(logged)" as it already was.
    const morning = await seedWorkoutLog(ALICE, "2026-05-06", {
      planDayId: wednesdayPlanDayId,
      planId,
      focus: "Morning run",
      startedAt: new Date("2026-05-06T06:30:00Z"),
    });
    const evening = await seedWorkoutLog(ALICE, "2026-05-06", {
      planDayId: wednesdayPlanDayId,
      planId,
      focus: "Evening intervals",
      startedAt: new Date("2026-05-06T18:00:00Z"),
    });

    const entries = await storage.timeline.getTimeline(ALICE);
    const wednesday = entries.filter((e) => e.date === "2026-05-06");

    expect(wednesday).toHaveLength(2);
    expect(wednesday.find((e) => e.planDayId === wednesdayPlanDayId)).toMatchObject({
      type: "logged",
      workoutLogId: evening.id,
    });
    const other = wednesday.find((e) => e.workoutLogId === morning.id);
    expect(other).toMatchObject({ type: "logged", focus: "Morning run", planId, planName: "Alice's block" });
    // The plan asked for one session: the completion rates count the day once.
    expect(wednesday.filter((e) => !isUnplannedLog(e)).map((e) => e.workoutLogId)).toEqual([evening.id]);
    expect(other?.planDayId).toBeUndefined();
    // The plan day itself is not shown a second time as planned.
    expect(wednesday.some((e) => e.type === "planned")).toBe(false);
  });

  it("keeps a log on a retired plan's dropped days in the default timeline (C17)", async () => {
    // Retired on the very day its Monday session was logged, as superseding it
    // with a plan that starts today does.
    await db.update(trainingPlans).set({ retiredOn: "2026-05-04" }).where(eq(trainingPlans.id, planId));

    const entries = await storage.timeline.getTimeline(ALICE);

    // Every day from the cutoff on is dropped as a plan day...
    expect(entries.some((e) => e.type === "planned")).toBe(false);
    // ...but the session the athlete actually did is still there, once.
    const monday = entries.filter((e) => e.date === "2026-05-04");
    expect(monday).toHaveLength(1);
    expect(monday[0]).toMatchObject({
      type: "logged",
      status: "completed",
      workoutLogId: linkedLogId,
      planId,
      planName: "Alice's block",
    });
    expect(monday[0].planDayId).toBeUndefined();
    expect(entries.some((e) => e.focus === "Bob's run")).toBe(false);

    // The paged read sees it too, and the retired plan's own view still shows
    // it on its plan day, never twice.
    const page = await storage.timeline.getTimelinePage(ALICE, { limit: 50 });
    expect(page.entries.filter((e) => e.workoutLogId === linkedLogId)).toHaveLength(1);
    const own = await storage.timeline.getTimeline(ALICE, planId);
    expect(own.filter((e) => e.workoutLogId === linkedLogId)).toEqual([
      expect.objectContaining({ planDayId: linkedPlanDayId }),
    ]);
  });

  it("returns nothing for an athlete with no history", async () => {
    await seedUser("timeline-nobody");

    expect(await storage.timeline.getTimeline("timeline-nobody")).toEqual([]);
  });
});
