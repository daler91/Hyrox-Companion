import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { storage } from "../../storage";
import { calculateTrainingLoad } from "../trainingLoadService";
import { fetchFuelledLoads, fetchTrainingLoadWindow, fetchTrainingLoadWindows } from "./dailyLoad";

vi.mock("../../storage", () => ({
  storage: {
    analytics: {
      getWorkoutLogsByDateRange: vi.fn().mockResolvedValue([]),
      getTrainingLoadSets: vi.fn().mockResolvedValue([]),
      getExerciseLoadTags: vi.fn().mockResolvedValue([]),
    },
    users: { getUser: vi.fn() },
    timeline: { getUpcomingPlannedDays: vi.fn(), getPlannedDaysBetween: vi.fn() },
    plans: { getActivePlan: vi.fn() },
  },
}));

// EWMA_WARMUP_DAYS is a real value, not a stub: the fetch range is derived from
// it, and one assertion below pins that range (audit H21).
vi.mock("../trainingLoadService", () => ({ calculateTrainingLoad: vi.fn(), EWMA_WARMUP_DAYS: 56 }));

/** A minimal DailyTrainingLoad row — only the fields the window reads. */
function load(date: string, utss: number, extra: Record<string, unknown> = {}) {
  return { date, utss, acuteEwma: null, chronicEwma: null, tsb: null, ...extra } as never;
}

const DATE = "2026-06-22";

// DATE is today: what a day has ahead of it depends on whether it is past.
vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${DATE}T12:00:00Z`) });
afterAll(() => vi.useRealTimers());

describe("fetchTrainingLoadWindow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations, so undo the logs and sets the
    // fetchTrainingLoadWindows suite below installs (it may run first).
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
    vi.mocked(storage.analytics.getTrainingLoadSets).mockResolvedValue([]);
    vi.mocked(storage.users.getUser).mockResolvedValue({ weightUnit: "kg", distanceUnit: "km" } as never);
    vi.mocked(storage.timeline.getUpcomingPlannedDays).mockResolvedValue([]);
    vi.mocked(storage.plans.getActivePlan).mockResolvedValue(undefined);
    vi.mocked(calculateTrainingLoad).mockReturnValue({ dailyLoads: [] } as never);
  });

  it("builds a trailing recent-load window that includes rest days as 0", async () => {
    vi.mocked(calculateTrainingLoad).mockReturnValue({
      dailyLoads: [
        load("2026-06-20", 80), // two days ago — a hard session
        load(DATE, 0, { acuteEwma: 60, tsb: -10 }), // today is a fatigued rest day
      ],
    } as never);

    const w = await fetchTrainingLoadWindow("u1", DATE, { includeFuture: false });

    expect(w.dayUtss).toBe(0);
    expect(w.recentLoads).toHaveLength(7);
    // index 5 == day-2 (loop pushes day-7 first … day-1 last).
    expect(w.recentLoads[5]).toBe(80);
    expect(w.recentLoads.filter((v) => v === 0)).toHaveLength(6);
    expect(w.acuteEwma).toBe(60);
    expect(w.tsb).toBe(-10);
    // The EWMAs start at the first log in whatever range is fetched, so the
    // fetch must cover the warmup even though recentLoads only reads 7 days.
    // Fetching 7 handed the effective target a 28-day baseline built from one
    // week: 26.1 against a true 107.2 for a tapering athlete (audit H21).
    // It starts on the 28-day grid boundary at or before the 56-day warmup
    // (2026-04-27), so the same day reads the same history in any range (C31).
    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith(
      "u1",
      "2026-04-20",
      DATE,
    );
    expect(calculateTrainingLoad).toHaveBeenCalledWith(
      [],
      [],
      [],
      expect.objectContaining({ currentDate: DATE, historyFrom: "2026-04-20" }),
    );
    // Nothing of the future when includeFuture is false.
    expect(vi.mocked(storage.plans).getActivePlan.mock.calls).toEqual([]);
    expect(w.upcoming).toEqual([]);
    expect(w.phase).toBeNull();
  });

  it("estimates upcoming planned load within the horizon and drops far-off sessions", async () => {
    const session = { focus: "Tempo run", mainWorkout: "Tempo", accessory: null };
    vi.mocked(calculateTrainingLoad).mockReturnValue({ dailyLoads: [load(DATE, 50)] } as never);
    vi.mocked(storage.timeline.getUpcomingPlannedDays).mockResolvedValue([
      { ...session, date: "2026-06-23", expectedDurationMin: 60, expectedRpe: 8, structureBlocks: [], exerciseSets: [] },
      { ...session, date: "2026-06-26", expectedDurationMin: 90, expectedRpe: 9, structureBlocks: [], exerciseSets: [] },
    ] as never);

    const w = await fetchTrainingLoadWindow("u1", DATE, { includeFuture: true });

    // Only the next-day session is within the 2-day pre-load horizon.
    expect(w.upcoming).toEqual([{ daysAhead: 1, plannedUtss: 112.8 }]); // 60 × (0.6 + 0.8² × 2)
  });

  it("derives the plan phase + days-until-race from the active plan", async () => {
    vi.mocked(calculateTrainingLoad).mockReturnValue({ dailyLoads: [load(DATE, 40)] } as never);
    vi.mocked(storage.plans.getActivePlan).mockResolvedValue({
      startDate: "2026-05-01",
      endDate: "2026-08-01",
      raceDate: "2026-07-02",
      totalWeeks: 8,
    } as never);

    const w = await fetchTrainingLoadWindow("u1", DATE, { includeFuture: true });

    // ~7 weeks into an 8-week plan ⇒ race week; race is 10 days out.
    expect(w.phase).toBe("race_week");
    expect(w.daysUntilRace).toBe(10);
  });
});

// The day of a hard evening session sat at a rest-day target until the session
// was logged, after the training it was meant to fuel.
describe("a session planned for the day and not done yet", () => {
  const NEXT = "2026-06-23";
  // 60 x (0.6 + 0.8² x 2) = 112.8.
  const planned = (overrides: Record<string, unknown> = {}) => ({
    planDayId: "pd-1",
    date: DATE,
    focus: "Intervals",
    mainWorkout: "6 x 800 m",
    accessory: null,
    expectedDurationMin: 60,
    expectedRpe: 8,
    structureBlocks: [],
    exerciseSets: [],
    ...overrides,
  });
  const run = {
    id: "strava",
    date: DATE,
    planDayId: null,
    source: "strava",
    focus: "Run",
    mainWorkout: "Morning Run",
    accessory: null,
  };
  const setUp = (
    days: Record<string, unknown>[],
    logs: Record<string, unknown>[] = [],
    logged = 0,
  ) => {
    vi.mocked(storage.timeline).getUpcomingPlannedDays.mockResolvedValue(days as never);
    vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mockResolvedValue(logs as never);
    vi.mocked(calculateTrainingLoad).mockReturnValue({ dailyLoads: [load(DATE, logged)] } as never);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(storage.analytics.getTrainingLoadSets).mockResolvedValue([]);
    vi.mocked(storage.users).getUser.mockResolvedValue({
      weightUnit: "kg",
      distanceUnit: "km",
    } as never);
    vi.mocked(storage.plans).getActivePlan.mockReset();
  });

  /** The day's load as each kind of target reads it, which must agree. */
  async function loadOf(date: string) {
    const window = await fetchTrainingLoadWindow("u1", date, { includeFuture: false });
    const alone = await fetchFuelledLoads("u1", date, date);
    const day = alone.find((d) => d.date === date);
    expect(day?.utss ?? 0).toBe(window.dayUtss);
    expect(day?.plannedUtss ?? 0).toBe(window.plannedUtss);
    return { dayUtss: window.dayUtss, plannedUtss: window.plannedUtss };
  }

  it("counts towards the day's load", async () => {
    setUp([planned()]);
    expect(await loadOf(DATE)).toEqual({ dayUtss: 112.8, plannedUtss: 112.8 });
  });

  it("is replaced by its log", async () => {
    // The plan day is completed, so it is no longer among the open ones.
    setUp([], [{ id: "w1", date: DATE, planDayId: "pd-1" }], 98);
    expect(await loadOf(DATE)).toEqual({ dayUtss: 98, plannedUtss: 0 });
  });

  it("adds to the other session of the day, already logged", async () => {
    setUp([planned()], [{ id: "am", date: DATE, planDayId: "pd-am" }], 30);
    expect(await loadOf(DATE)).toEqual({ dayUtss: 142.8, plannedUtss: 112.8 });
  });

  it("is not counted twice beside a recording that may be it", async () => {
    const unlinked = [{ ...run, suggestedPlanDayId: null }];
    setUp([planned()], unlinked, 110);
    expect(await loadOf(DATE)).toEqual({ dayUtss: 112.8, plannedUtss: 2.8 });

    setUp([planned()], unlinked, 130);
    expect(await loadOf(DATE)).toEqual({ dayUtss: 130, plannedUtss: 0 });
  });

  it("adds to an unlinked recording that cannot be it", async () => {
    const lifting = planned({ focus: "Strength", mainWorkout: "5x5 squat, farmers carry 4 x 40 m" });
    setUp([lifting], [run], 40);
    expect(await loadOf(DATE)).toEqual({ dayUtss: 152.8, plannedUtss: 112.8 });
    // Beside a run it could be, only that run's load is held against the recording.
    setUp([lifting, planned({ expectedDurationMin: 30 })], [run], 40);
    expect(await loadOf(DATE)).toEqual({ dayUtss: 169.2, plannedUtss: 129.2 });
  });

  it("sums the day's sessions, and leaves the other days' out", async () => {
    setUp([planned(), planned({ expectedDurationMin: 30 }), planned({ date: NEXT })]);
    expect((await loadOf(DATE)).dayUtss).toBe(169.2);
  });

  it("reads a day with no exercise table from its text, but not a rest day's", async () => {
    const text = { expectedDurationMin: null, expectedRpe: null };
    setUp([planned({ ...text, mainWorkout: "50 min tempo" })]);
    // 50 min at the assumed RPE 5: 50 x 1.1.
    expect((await loadOf(DATE)).dayUtss).toBe(55);

    setUp([planned({ ...text, focus: "Rest", mainWorkout: "Rest day. Optional 30 min walk" })]);
    expect((await loadOf(DATE)).dayUtss).toBe(0);
  });

  it("counts nothing for a day turned into a rest day, whatever is left on it", async () => {
    const rest = { focus: "Rest", mainWorkout: "Rest day" };
    setUp([planned(rest), planned({ ...rest, date: NEXT })]);
    expect((await loadOf(DATE)).dayUtss).toBe(0);
    // Nor is there anything to bring carbs forward for.
    const window = await fetchTrainingLoadWindow("u1", DATE, { includeFuture: true });
    expect(window.upcoming).toEqual([{ daysAhead: 1, plannedUtss: 0 }]);
  });

  it("asks for every open session up to the last day, and the days it pre-loads for", async () => {
    setUp([]);
    await fetchFuelledLoads("u1", DATE, NEXT);
    const timeline = vi.mocked(storage.timeline);
    expect(timeline.getUpcomingPlannedDays.mock.lastCall).toEqual(["u1", undefined, NEXT]);
    await fetchTrainingLoadWindows("u1", [DATE, NEXT], { includeFuture: true });
    expect(timeline.getUpcomingPlannedDays.mock.lastCall).toEqual(["u1", undefined, "2026-06-25"]);
  });
});

// A day pre-loaded for tomorrow's session went back to a lower target, and could
// turn from missed to hit, once that session was logged.
describe("the sessions a past day had ahead of it", () => {
  const YESTERDAY = "2026-06-21";
  const TOMORROW = "2026-06-23";
  const session = (planDayId: string, date: string) => ({
    planDayId,
    date,
    focus: "Long run",
    mainWorkout: "Long run",
    accessory: null,
    expectedDurationMin: 60,
    expectedRpe: 8,
    structureBlocks: [],
    exerciseSets: [],
  });
  const PLAN = [session("pd-today", DATE), session("pd-tomorrow", TOMORROW)];
  const upcomingOn = async (dates: string[], user?: Record<string, unknown>) => {
    const windows = await fetchTrainingLoadWindows("u1", dates, {
      includeFuture: true,
      user: user as never,
    });
    return dates.map((date) => windows.get(date)?.upcoming.map((u) => u.daysAhead));
  };
  /** The plan and the logs, with the days in `done` no longer open. */
  const setUp = (done: string[], logs: { planDayId: string; date: string }[] = []) => {
    const open = PLAN.filter((day) => !done.includes(day.planDayId));
    vi.mocked(storage.timeline).getUpcomingPlannedDays.mockResolvedValue(open as never);
    vi.mocked(storage.timeline).getPlannedDaysBetween.mockResolvedValue(PLAN as never);
    vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mockResolvedValue(
      logs.map((log, i) => ({ id: `w${i}`, ...log })) as never,
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(storage.analytics).getTrainingLoadSets.mockResolvedValue([]);
    vi.mocked(storage.users).getUser.mockResolvedValue({ distanceUnit: "km" } as never);
    vi.mocked(storage.plans).getActivePlan.mockResolvedValue(undefined);
    vi.mocked(calculateTrainingLoad).mockReturnValue({ dailyLoads: [] } as never);
  });

  it("stay when they are done, skipped or missed", async () => {
    setUp([]);
    const before = await upcomingOn([YESTERDAY, DATE]);
    expect(before).toEqual([[1, 2], [1]]);

    setUp(["pd-today"], [{ planDayId: "pd-today", date: DATE }]);
    expect(await upcomingOn([YESTERDAY, DATE])).toEqual(before);
    setUp(["pd-today"]);
    expect(await upcomingOn([YESTERDAY, DATE])).toEqual(before);
  });

  it("leave today by what is still open", async () => {
    setUp(["pd-tomorrow"]);
    expect(await upcomingOn([DATE])).toEqual([[]]);
    expect(vi.mocked(storage.timeline).getPlannedDaysBetween.mock.calls).toEqual([]);
  });

  it("do not include one that was already done by then", async () => {
    setUp(
      ["pd-today"],
      [
        { planDayId: "pd-today", date: DATE },
        { planDayId: "pd-today", date: YESTERDAY },
      ],
    );
    expect(await upcomingOn([YESTERDAY])).toEqual([[2]]);
  });

  it("are read for the past days asked for and no more", async () => {
    setUp([]);
    await upcomingOn(["2026-06-18", "2026-07-30"]);
    expect(vi.mocked(storage.timeline).getPlannedDaysBetween.mock.calls).toEqual([
      ["u1", "2026-06-19", TOMORROW],
    ]);
    vi.clearAllMocks();
    await fetchTrainingLoadWindow("u1", YESTERDAY, { includeFuture: false });
    expect(vi.mocked(storage.timeline).getPlannedDaysBetween.mock.calls).toEqual([]);
  });

  it("go by the athlete's own date", async () => {
    setUp(["pd-today"]);
    // Noon UTC on DATE is already the next day in Kiritimati.
    expect(await upcomingOn([DATE], { userTimezone: "Pacific/Kiritimati" })).toEqual([[1]]);
    expect(await upcomingOn([YESTERDAY], { userTimezone: "UTC" })).toEqual([[1, 2]]);
  });
});

// C31 (CODEBASE_ANALYSIS_2026-10-03): the daily summary and the fuelling range
// both build windows here, and a day's window must not depend on the range
// that asked for it. Each day's history starts on a fixed 28-day grid, at
// least the 56-day warmup back, and one engine pass serves a whole boundary.
describe("fetchTrainingLoadWindows", () => {
  const LOGS = [
    { id: "w-apr", date: "2026-04-30" },
    { id: "w-jun", date: "2026-06-19" },
    { id: "w-jul", date: "2026-07-29" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(storage.users.getUser).mockResolvedValue({ weightUnit: "kg", distanceUnit: "km" } as never);
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue(LOGS as never);
    vi.mocked(storage.analytics.getTrainingLoadSets).mockResolvedValue([
      { workoutLogId: "w-apr", date: "2026-04-30" },
      { workoutLogId: "w-jul", date: "2026-07-29" },
    ] as never);
    const scoreAsOf = (...args: unknown[]) => {
      const { currentDate } = args[3] as { currentDate: string };
      return { dailyLoads: [load(currentDate, currentDate === "2026-07-30" ? 70 : 40)] };
    };
    vi.mocked(calculateTrainingLoad).mockImplementation(scoreAsOf as never);
  });

  it("reads the span once and scores each grid boundary's days from that boundary", async () => {
    const dates = ["2026-07-30", "2026-06-20", "2026-06-22"];
    const windows = await fetchTrainingLoadWindows("u1", dates, { includeFuture: false });

    // One read, from the first day's history start to the last day.
    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledTimes(1);
    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith(
      "u1",
      "2026-04-20",
      "2026-07-30",
    );
    // June 20 and 22 share the 2026-04-20 boundary; July 30's is 2026-05-18.
    expect(calculateTrainingLoad).toHaveBeenCalledTimes(2);
    expect(calculateTrainingLoad).toHaveBeenNthCalledWith(
      1,
      [LOGS[0], LOGS[1]],
      [{ workoutLogId: "w-apr", date: "2026-04-30" }],
      [],
      expect.objectContaining({ currentDate: "2026-06-22", historyFrom: "2026-04-20" }),
    );
    // The April log predates July 30's history start, so it is not fed in.
    expect(calculateTrainingLoad).toHaveBeenNthCalledWith(
      2,
      [LOGS[1], LOGS[2]],
      [{ workoutLogId: "w-jul", date: "2026-07-29" }],
      [],
      expect.objectContaining({ currentDate: "2026-07-30", historyFrom: "2026-05-18" }),
    );
    expect([...windows.keys()]).toEqual(["2026-06-20", "2026-06-22", "2026-07-30"]);
    expect(windows.get("2026-07-30")?.dayUtss).toBe(70);
  });

  it("feeds a day the same history whether it is asked for alone or within a range", async () => {
    await fetchTrainingLoadWindows("u1", ["2026-06-22"], { includeFuture: false });
    const alone = vi.mocked(calculateTrainingLoad).mock.calls[0];
    vi.mocked(calculateTrainingLoad).mockClear();

    // A wider range: June 1 starts an earlier boundary (2026-03-23), and the
    // read now starts there too, but June 22 is still scored from its own.
    await fetchTrainingLoadWindows("u1", ["2026-06-01", "2026-06-22"], { includeFuture: false });
    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenLastCalledWith(
      "u1",
      "2026-03-23",
      "2026-06-22",
    );
    const inRange = vi
      .mocked(calculateTrainingLoad)
      .mock.calls.find(([, , , opts]) => opts?.currentDate === "2026-06-22");

    expect(alone?.[3]).toMatchObject({ currentDate: "2026-06-22", historyFrom: "2026-04-20" });
    expect(inRange?.[3]).toMatchObject({ currentDate: "2026-06-22", historyFrom: "2026-04-20" });
    expect(inRange?.[0]).toEqual(alone?.[0]);
    expect(inRange?.[1]).toEqual(alone?.[1]);
  });

  it("reads nothing when no day needs a window", async () => {
    const none = await fetchTrainingLoadWindows("u1", [], { includeFuture: true });
    expect(none).toEqual(new Map());
    expect(storage.analytics.getWorkoutLogsByDateRange).not.toHaveBeenCalled();
    expect(storage.timeline.getUpcomingPlannedDays).not.toHaveBeenCalled();
  });
});
