import { beforeEach, describe, expect, it, vi } from "vitest";

import type { IStorage } from "../storage";
import { makeGrade } from "./sessionGrades/testFixtures";
import {
  buildWeeklyReview,
  isWeekParamValid,
  listPersonalRecordsInRange,
  resolveReviewWeek,
  summarizeWeekGrades,
} from "./weeklyReviewService";

const grading = vi.hoisted(() => ({ gradeWorkoutLogs: vi.fn() }));
vi.mock("./sessionGrades/sessionGradeService", () => ({ gradeWorkoutLogs: grading.gradeWorkoutLogs }));

vi.mock("./analyticsService", () => ({
  // The PR calculation has its own suite; here it is a seam, so tests can hand
  // the review a record set without constructing exercise sets.
  calculatePersonalRecords: vi.fn(() => ({})),
}));

// Wednesday of the week opening Mon 2026-06-15. The completed week before it is
// Mon 2026-06-08 → Sun 2026-06-14.
const WEDNESDAY = new Date("2026-06-17T12:00:00Z");
const LAST_WEEK = { start: "2026-06-08", end: "2026-06-14" };

function log(overrides: Record<string, unknown> = {}) {
  return {
    id: "wl-1",
    date: "2026-06-10",
    focus: "Threshold Intervals",
    duration: 60,
    rpe: 7,
    source: "manual",
    planDayId: "pd-1",
    compliancePct: 92,
    matchedSetCount: 11,
    addedSetCount: 1,
    removedSetCount: 0,
    ...overrides,
  };
}

function planDay(overrides: Record<string, unknown> = {}) {
  return {
    id: "pd-1",
    date: "2026-06-10",
    focus: "Threshold Intervals",
    mainWorkout: "6x800m",
    status: "completed",
    skipReason: null,
    planName: "12-week build",
    ...overrides,
  };
}

interface StorageFixture {
  logs?: ReturnType<typeof log>[];
  planDays?: ReturnType<typeof planDay>[];
  priorLogs?: ReturnType<typeof log>[];
  priorPlanDays?: ReturnType<typeof planDay>[];
  annotations?: Record<string, unknown>[];
  user?: Record<string, unknown> | null;
  intents?: Map<string, string | null>;
}

function storageFor(fixture: StorageFixture = {}) {
  const {
    logs = [],
    planDays = [],
    priorLogs = [],
    priorPlanDays = [],
    annotations = [],
    user = { weeklyGoal: 4, userTimezone: "UTC" },
  } = fixture;

  // Both range readers are called twice — current week then prior week — so the
  // fixtures are keyed on the range rather than on call order.
  const getWorkoutLogsByDateRange = vi.fn((_userId: string, from: string) =>
    Promise.resolve(from === LAST_WEEK.start ? logs : priorLogs),
  );
  const getPlanDaysByDateRange = vi.fn((_userId: string, from: string) =>
    Promise.resolve(from === LAST_WEEK.start ? planDays : priorPlanDays),
  );

  return {
    users: { getUser: vi.fn().mockResolvedValue(user) },
    analytics: {
      getWorkoutLogsByDateRange,
      getPlanDaysByDateRange,
      getExerciseSetsForRecordsInRange: vi.fn().mockResolvedValue([]),
    },
    timelineAnnotations: { list: vi.fn().mockResolvedValue(annotations) },
    weeklyReviews: { getIntents: vi.fn().mockResolvedValue(fixture.intents ?? new Map()) },
  } as unknown as IStorage;
}

describe("resolveReviewWeek", () => {
  it("defaults to the most recently completed week", () => {
    expect(resolveReviewWeek(WEDNESDAY, "UTC")).toEqual({
      week: { weekStart: LAST_WEEK.start, weekEnd: LAST_WEEK.end },
      isCurrentWeek: false,
    });
  });

  it("anchors any date inside the requested week to that week", () => {
    // A link to a Thursday must open its week, not 400 for not being a Monday.
    for (const date of ["2026-06-15", "2026-06-18", "2026-06-21"]) {
      expect(resolveReviewWeek(WEDNESDAY, "UTC", date).week).toEqual({
        weekStart: "2026-06-15",
        weekEnd: "2026-06-21",
      });
    }
  });

  it("flags the in-progress week so totals can read as 'so far'", () => {
    expect(resolveReviewWeek(WEDNESDAY, "UTC", "2026-06-17").isCurrentWeek).toBe(true);
    expect(resolveReviewWeek(WEDNESDAY, "UTC", LAST_WEEK.start).isCurrentWeek).toBe(false);
  });

  it("resolves the current week against the athlete's timezone", () => {
    // 23:30 Sunday UTC is already Monday in Sydney, so the two athletes are in
    // different weeks at the same instant.
    const instant = new Date("2026-06-14T23:30:00Z");
    expect(resolveReviewWeek(instant, "Australia/Sydney").week.weekStart).toBe("2026-06-08");
    expect(resolveReviewWeek(instant, "UTC").week.weekStart).toBe("2026-06-01");
  });
});

describe("isWeekParamValid", () => {
  it("accepts real calendar dates", () => {
    expect(isWeekParamValid("2026-06-15")).toBe(true);
    expect(isWeekParamValid("2024-02-29")).toBe(true);
  });

  it("rejects a well-formed but impossible date", () => {
    // The regex-only schema used elsewhere passes these, and they then roll
    // forward silently into a week the athlete never asked for.
    expect(isWeekParamValid("2026-02-31")).toBe(false);
    expect(isWeekParamValid("2026-13-01")).toBe(false);
    expect(isWeekParamValid("2023-02-29")).toBe(false);
  });

  it("rejects malformed and non-string inputs", () => {
    expect(isWeekParamValid("2026-6-1")).toBe(false);
    expect(isWeekParamValid("last-week")).toBe(false);
    expect(isWeekParamValid(undefined)).toBe(false);
    expect(isWeekParamValid(20260615)).toBe(false);
  });

  // CL9 (CODEBASE_ANALYSIS_2026-10-03): the shared calendar check takes the
  // same dates the regex-and-components copy here did, and never throws.
  it("rejects a year that is not four digits, and an empty param, without throwing", () => {
    expect(isWeekParamValid("20266-06-15")).toBe(false);
    // Date.UTC reads a year below 100 as 19xx.
    expect(isWeekParamValid("0050-06-15")).toBe(false);
    expect(isWeekParamValid("")).toBe(false);
    expect(isWeekParamValid("2026-06-15T00:00:00Z")).toBe(false);
  });
});

describe("listPersonalRecordsInRange", () => {
  const prs = {
    "Back Squat": {
      category: "strength",
      customLabel: null,
      maxWeight: { value: 140, date: "2026-06-10", workoutLogId: "wl-1" },
      estimated1RM: { value: 165, date: "2026-05-02", workoutLogId: "wl-0" },
    },
    "Wall Balls": {
      category: "functional",
      customLabel: null,
      bestTime: { value: 240, date: "2026-06-14", workoutLogId: "wl-2" },
    },
  };

  it("returns the records themselves, per metric, inside the window", () => {
    const records = listPersonalRecordsInRange(prs, LAST_WEEK.start, LAST_WEEK.end);
    expect(records).toEqual([
      { exerciseName: "Back Squat", customLabel: null, category: "strength", metric: "maxWeight", value: 140, date: "2026-06-10", workoutLogId: "wl-1" },
      { exerciseName: "Wall Balls", customLabel: null, category: "functional", metric: "bestTime", value: 240, date: "2026-06-14", workoutLogId: "wl-2" },
    ]);
  });

  it("excludes bests first achieved outside the window", () => {
    // The May e1RM is still an all-time best; it is just not this week's news.
    const records = listPersonalRecordsInRange(prs, LAST_WEEK.start, LAST_WEEK.end);
    expect(records.some((r) => r.metric === "estimated1RM")).toBe(false);
  });
});

describe("buildWeeklyReview", () => {
  beforeEach(() => vi.clearAllMocks());

  // ⚡ Bolt: the review used to load the athlete's whole set history.
  it("reads the full history of only the exercises logged that week for its records", async () => {
    const storage = storageFor({});

    await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(vi.mocked(storage.analytics).getExerciseSetsForRecordsInRange.mock.calls).toEqual([
      ["u1", LAST_WEEK.start, LAST_WEEK.end, { onlyTraining: true }],
    ]);
  });

  it("reports sessions logged and plan completions as separate numbers", async () => {
    // Three sessions logged, only one of them planned: a single rate over these
    // two sources would read 300%. This is the case the split exists for.
    const storage = storageFor({
      logs: [
        log({ id: "wl-1", planDayId: "pd-1" }),
        log({ id: "wl-2", date: "2026-06-11", planDayId: null, rpe: 5 }),
        log({ id: "wl-3", date: "2026-06-12", planDayId: null, rpe: 9 }),
      ],
      planDays: [planDay({ id: "pd-1", status: "completed" })],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.current.sessionsLogged).toBe(3);
    expect(review.current.sessionsPlanned).toBe(1);
    expect(review.current.plannedCompleted).toBe(1);
    expect(review.current.plannedCompleted).toBeLessThanOrEqual(review.current.sessionsPlanned);
  });

  it("counts every plan-day status from one source", async () => {
    const storage = storageFor({
      logs: [log()],
      planDays: [
        planDay({ id: "pd-1", status: "completed" }),
        planDay({ id: "pd-2", date: "2026-06-11", status: "missed" }),
        planDay({ id: "pd-3", date: "2026-06-12", status: "skipped", skipReason: "injured" }),
        planDay({ id: "pd-4", date: "2026-06-13", status: "planned" }),
      ],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.current).toMatchObject({
      sessionsPlanned: 4,
      plannedCompleted: 1,
      missed: 1,
      skipped: 1,
      outstanding: 1,
    });
  });

  it("reads a week with every session done as such, whatever became of its rest days", async () => {
    const rest = { focus: "Rest", mainWorkout: "Complete rest or light walk" };
    const week = [
      ...Array.from({ length: 5 }, (_, i) => planDay({ id: `pd-${i}`, date: `2026-06-0${8 + (i % 2)}`, status: "completed" })),
      planDay({ id: "rest-1", date: "2026-06-13", status: "missed", ...rest }),
      planDay({ id: "rest-2", date: "2026-06-14", status: "planned", ...rest }),
    ];
    const storage = storageFor({ logs: [log()], planDays: week, priorPlanDays: week });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    const allDone = { sessionsPlanned: 5, plannedCompleted: 5, missed: 0, outstanding: 0 };
    expect(review.current).toMatchObject(allDone);
    expect(review.previous).toMatchObject(allDone);
    expect(review.plannedDays).toEqual([]);
    expect(review.hasPlan).toBe(true);
  });

  it("frames no completion around a week the plan kept free", async () => {
    const storage = storageFor({
      planDays: [planDay({ status: "planned", focus: "Rest", mainWorkout: "Complete rest" })],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.hasPlan).toBe(false);
  });

  it("lists what did not happen, with the skip reason, and omits completions", async () => {
    const storage = storageFor({
      planDays: [
        planDay({ id: "pd-1", status: "completed" }),
        planDay({ id: "pd-2", date: "2026-06-11", status: "skipped", skipReason: "injured", focus: "Sled Push" }),
      ],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    // The completed day is already in `sessions` with far more detail.
    expect(review.plannedDays).toEqual([
      { planDayId: "pd-2", date: "2026-06-11", focus: "Sled Push", status: "skipped", skipReason: "injured", priority: "supporting", recovery: null, planName: "12-week build", excused: false },
    ]);
  });

  it("names a missed day the athlete let go, and each day's tier", async () => {
    const storage = storageFor({
      planDays: [
        planDay({ id: "pd-1", date: "2026-06-08", status: "missed", focus: "Threshold run", recovery: "let_go" }),
        planDay({ id: "pd-2", date: "2026-06-09", status: "missed", focus: "Easy run" }),
        // A let-go the day has since moved past (logged late) is not shown.
        planDay({ id: "pd-3", date: "2026-06-10", status: "planned", focus: "Strength", priority: "key", recovery: "let_go" }),
      ],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.plannedDays.map((day) => [day.planDayId, day.priority, day.recovery])).toEqual([
      ["pd-1", "key", "let_go"],
      ["pd-2", "optional", null],
      ["pd-3", "key", null],
    ]);
    // Counted as let go, not missed; the stale let-go on a planned day is outstanding.
    expect(review.current).toMatchObject({ missed: 1, letGo: 1, outstanding: 1 });
  });

  it("carries the adherence add/drop detail per session", async () => {
    const storage = storageFor({ logs: [log({ addedSetCount: 2, removedSetCount: 3, compliancePct: 71 })] });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.sessions[0]).toMatchObject({ compliancePct: 71, addedSetCount: 2, removedSetCount: 3 });
  });

  it("compares against the week before", async () => {
    const storage = storageFor({
      logs: [log({ id: "wl-1", duration: 60, rpe: 8 }), log({ id: "wl-2", date: "2026-06-11", duration: 30, rpe: 6 })],
      priorLogs: [log({ id: "wl-0", date: "2026-06-03", duration: 45, rpe: 7 })],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.previous.sessionsLogged).toBe(1);
    expect(review.deltas).toEqual({ sessionsLogged: 1, totalDurationMin: 45, avgRpe: 0 });
  });

  it("leaves the RPE delta null when a week has no RPE at all", async () => {
    // Otherwise "no data" renders identically to "effort collapsed".
    const storage = storageFor({
      logs: [log({ rpe: 8 })],
      priorLogs: [log({ id: "wl-0", date: "2026-06-03", rpe: null })],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.previous.avgRpe).toBeNull();
    expect(review.deltas.avgRpe).toBeNull();
  });

  it("keeps annotations that overlap the week, not just those inside it", async () => {
    const storage = storageFor({
      annotations: [
        { id: "a1", type: "injury", startDate: "2026-05-25", endDate: "2026-06-20", note: "Achilles" },
        { id: "a2", type: "travel", startDate: "2026-07-01", endDate: "2026-07-05", note: null },
      ],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    // A three-week injury covers this week without starting or ending in it.
    expect(review.annotations.map((a) => a.id)).toEqual(["a1"]);
  });

  it("flags the planless athlete so no completion framing is applied", async () => {
    const storage = storageFor({ logs: [log({ planDayId: null })], planDays: [] });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.hasPlan).toBe(false);
    expect(review.current.sessionsLogged).toBe(1);
    expect(review.current.sessionsPlanned).toBe(0);
  });

  it("reads as an empty week rather than a failure when nothing was logged or planned", async () => {
    const review = await buildWeeklyReview(storageFor(), "u1", { now: WEDNESDAY });

    expect(review.hasPlan).toBe(false);
    expect(review.sessions).toEqual([]);
    expect(review.plannedDays).toEqual([]);
    expect(review.current.sessionsLogged).toBe(0);
    expect(review.deltas.avgRpe).toBeNull();
  });

  it("reports the timezone it actually resolved the week in", async () => {
    // A stale users.userTimezone must degrade to UTC rather than 500, and the
    // payload must not then label a UTC week with the unusable zone.
    const storage = storageFor({ user: { weeklyGoal: 4, userTimezone: "Mars/Olympus_Mons" } });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.timezone).toBe("UTC");
    expect(review.weekStart).toBe(LAST_WEEK.start);
  });

  it("queries exactly the requested week and the one before it", async () => {
    const storage = storageFor();

    await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith("u1", "2026-06-08", "2026-06-14", {
      onlyTraining: true,
    });
    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith("u1", "2026-06-01", "2026-06-07", {
      onlyTraining: true,
    });
    expect(storage.analytics.getPlanDaysByDateRange).toHaveBeenCalledWith("u1", "2026-06-08", "2026-06-14");
    expect(storage.analytics.getPlanDaysByDateRange).toHaveBeenCalledWith("u1", "2026-06-01", "2026-06-07");
  });

  it("falls back to the default weekly goal when the user row is missing", async () => {
    const review = await buildWeeklyReview(storageFor({ user: null }), "u1", { now: WEDNESDAY });

    expect(review.weeklyGoal).toBe(5);
    expect(review.timezone).toBe("UTC");
  });
});

describe("buildWeeklyReview — declared absences", () => {
  // Covers the whole reviewed week (Mon 08 → Sun 14) and beyond.
  const injury = { id: "a1", startDate: "2026-06-01", endDate: "2026-06-30", type: "injury", note: "Achilles" };

  it("moves a stored-missed day inside an absence out of `missed` into `excused`", async () => {
    // The realistic order of events: the sweep stamped the week `missed`, and
    // the athlete logged the injury afterwards.
    const storage = storageFor({
      planDays: [planDay({ id: "pd-1", date: "2026-06-10", status: "missed" })],
      annotations: [injury],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.current).toMatchObject({ missed: 0, excused: 1 });
  });

  it("moves a sweep-skipped planned day out of `outstanding` into `excused`", async () => {
    // Post-#1797 the sweep leaves covered days `planned`; a past week must not
    // report them as "still to do".
    const storage = storageFor({
      planDays: [planDay({ id: "pd-1", date: "2026-06-10", status: "planned" })],
      annotations: [injury],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.current).toMatchObject({ outstanding: 0, excused: 1 });
  });

  it("leaves what the athlete actually did alone", async () => {
    const storage = storageFor({
      logs: [log()],
      planDays: [
        planDay({ id: "pd-1", date: "2026-06-10", status: "completed" }),
        planDay({ id: "pd-2", date: "2026-06-11", status: "skipped", skipReason: "injured" }),
      ],
      annotations: [injury],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.current).toMatchObject({ plannedCompleted: 1, skipped: 1, excused: 0 });
  });

  it("does not excuse a missed day the absence does not cover", async () => {
    const storage = storageFor({
      planDays: [planDay({ id: "pd-1", date: "2026-06-10", status: "missed" })],
      annotations: [{ ...injury, startDate: "2026-06-12", endDate: "2026-06-13" }],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.current).toMatchObject({ missed: 1, excused: 0 });
  });

  it("flags the excused day in plannedDays so the row can read 'Not counted'", async () => {
    const storage = storageFor({
      planDays: [
        planDay({ id: "pd-1", date: "2026-06-10", status: "missed", focus: "Long Run" }),
        planDay({ id: "pd-2", date: "2026-06-13", status: "missed", focus: "Intervals" }),
      ],
      annotations: [{ ...injury, startDate: "2026-06-09", endDate: "2026-06-11" }],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.plannedDays).toEqual([
      expect.objectContaining({ planDayId: "pd-1", status: "missed", excused: true }),
      expect.objectContaining({ planDayId: "pd-2", status: "missed", excused: false }),
    ]);
  });

  it("applies the same rule to the comparison week's counts", async () => {
    // The prior week is Mon 01 → Sun 07; an absence there must not make last
    // week's delta read as a recovery from failure.
    const storage = storageFor({
      priorPlanDays: [planDay({ id: "pd-p", date: "2026-06-03", status: "missed" })],
      annotations: [{ ...injury, startDate: "2026-06-01", endDate: "2026-06-05" }],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.previous).toMatchObject({ missed: 0, excused: 1 });
  });

  it("splits the in-progress week on today: past covered days excused, future ones still to come", async () => {
    // Requesting the current week (Mon 15 → Sun 21; today is Wed 17). The
    // range-keyed fixture returns `planDays` only for LAST_WEEK, so the
    // current week's days ride in via `priorPlanDays`.
    const storage = storageFor({
      priorPlanDays: [
        planDay({ id: "pd-past", date: "2026-06-16", status: "planned" }),
        planDay({ id: "pd-future", date: "2026-06-19", status: "planned" }),
      ],
      annotations: [{ id: "a2", startDate: "2026-06-15", endDate: "2026-06-21", type: "travel", note: null }],
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY, week: "2026-06-17" });

    // Yesterday inside the travel range is excused; Friday hasn't been missed
    // yet — it is simply still planned.
    expect(review.current).toMatchObject({ excused: 1, outstanding: 1 });
  });
});

describe("buildWeeklyReview — intent", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns this week's intent to edit and last week's to show back", async () => {
    const storage = storageFor({
      intents: new Map([
        [LAST_WEEK.start, "three runs, and actually take the rest day"],
        ["2026-06-01", "get the sled work in"],
      ]),
    });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.intent).toBe("three runs, and actually take the rest day");
    expect(review.previousIntent).toBe("get the sled work in");
  });

  it("asks for both weeks in one round trip", async () => {
    const storage = storageFor();

    await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(storage.weeklyReviews.getIntents).toHaveBeenCalledWith("u1", [LAST_WEEK.start, "2026-06-01"]);
  });

  it("is null on both sides when the athlete has never written one", async () => {
    const review = await buildWeeklyReview(storageFor(), "u1", { now: WEDNESDAY });

    expect(review.intent).toBeNull();
    expect(review.previousIntent).toBeNull();
  });

  it("treats a cleared intent as absent rather than empty", async () => {
    // The row survives a clear (updatedAt stays meaningful), holding null.
    const storage = storageFor({ intents: new Map([[LAST_WEEK.start, null]]) });

    const review = await buildWeeklyReview(storage, "u1", { now: WEDNESDAY });

    expect(review.intent).toBeNull();
  });
});

describe("session grades on the review", () => {
  beforeEach(() => {
    grading.gradeWorkoutLogs.mockReset();
  });

  it("leaves grades off unless asked, so the weekly email pays nothing for them", async () => {
    const review = await buildWeeklyReview(storageFor({ logs: [log()] }), "u1", { now: WEDNESDAY });
    expect(grading.gradeWorkoutLogs).not.toHaveBeenCalled();
    expect(review.sessions[0]).not.toHaveProperty("grade");
    expect(review).not.toHaveProperty("gradeSummary");
  });

  it("puts each run's verdict on its row and sums the week in one line", async () => {
    grading.gradeWorkoutLogs.mockResolvedValue(
      new Map([
        ["wl-1", makeGrade({ workoutLogId: "wl-1", intent: "threshold", purpose: "threshold", verdict: "drifted_harder", headline: "Drifted harder than threshold" })],
        ["wl-2", makeGrade({ workoutLogId: "wl-2", verdict: "on_target" })],
      ]),
    );
    const review = await buildWeeklyReview(
      storageFor({ logs: [log(), log({ id: "wl-2", date: "2026-06-12" }), log({ id: "wl-3", date: "2026-06-13", planDayId: null })] }),
      "u1",
      { now: WEDNESDAY, includeSessionGrades: true },
    );
    expect(review.sessions.map((session) => session.grade?.verdict ?? null)).toEqual(["drifted_harder", "on_target", null]);
    expect(review.sessions[0]?.grade).toEqual({
      intent: "threshold",
      purpose: "threshold",
      verdict: "drifted_harder",
      confidence: "high",
      headline: "Drifted harder than threshold",
      streamStatus: "ok",
    });
    expect(review.gradeSummary).toEqual({ graded: 2, onTarget: 1, driftedHarder: 1, easyTooHard: 0 });
  });

  it("still serves the review when grading fails", async () => {
    grading.gradeWorkoutLogs.mockRejectedValue(new Error("db down"));
    const review = await buildWeeklyReview(storageFor({ logs: [log()] }), "u1", {
      now: WEDNESDAY,
      includeSessionGrades: true,
    });
    expect(review.sessions).toHaveLength(1);
    expect(review.sessions[0]).not.toHaveProperty("grade");
  });
});

describe("summarizeWeekGrades", () => {
  it("counts only definite verdicts, and has nothing to say without any", () => {
    expect(summarizeWeekGrades(new Map())).toBeNull();
    expect(
      summarizeWeekGrades(new Map([["a", makeGrade({ verdict: "inconclusive" })]])),
    ).toBeNull();
    expect(
      summarizeWeekGrades(
        new Map([
          ["a", makeGrade({ verdict: "crept_up" })],
          ["b", makeGrade({ verdict: "ungradeable" })],
        ]),
      ),
    ).toEqual({ graded: 1, onTarget: 0, driftedHarder: 0, easyTooHard: 1 });
  });
});
