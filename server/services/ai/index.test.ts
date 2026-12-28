import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AI_CONTEXT_TIMELINE_LIMIT } from "../../constants";
import { logger } from "../../logger";
import { calculateStreak } from "../../routeUtils";
import { storage } from "../../storage";
import type { MafTestResult, MafWorkoutAnalysis } from "../../storage/mafTests";
import { calculateTrainingLoad } from "../trainingLoadService";
import {
  computeCurrentWeek,
  computeExerciseGaps,
  computePlanPhase,
  computeProgressionFlags,
  computeRpeTrend,
  computeWeeklyVolume,
} from "./coachingInsights";
import { buildTrainingContext } from "./index";
import { summarizeMafTrend } from "./mafTrend";
import { buildNextSessionFuelling, buildNutritionTrainingContext } from "./nutritionContext";
import { makeTimelineDays } from "./testFixtures";
import { decideTrainingState } from "./trainingDecisionEngine";
import {
  calculateTrainingStats,
  collectRecentSkips,
  collectRecentWorkouts,
  getExerciseBreakdown,
  getStructuredExerciseStats,
} from "./trainingStats";

vi.mock("../../logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../routeUtils", () => ({ calculateStreak: vi.fn() }));
vi.mock("../trainingLoadService", () => ({ calculateTrainingLoad: vi.fn() }));
vi.mock("./coachingInsights", () => ({
  computeCurrentWeek: vi.fn(),
  computeExerciseGaps: vi.fn(),
  computePlanPhase: vi.fn(),
  computeProgressionFlags: vi.fn(),
  computeRpeTrend: vi.fn(),
  computeWeeklyVolume: vi.fn(),
}));
vi.mock("./mafTrend", () => ({ summarizeMafTrend: vi.fn() }));
vi.mock("./nutritionContext", () => ({
  buildNutritionTrainingContext: vi.fn(),
  buildNextSessionFuelling: vi.fn(),
}));
vi.mock("./trainingDecisionEngine", () => ({ decideTrainingState: vi.fn() }));
// The counts the experience level and the coverage-history gate read are real:
// with them mocked, future plan days counting as history went unnoticed (AI11).
vi.mock("./trainingStats", async (importOriginal) => ({
  countsAsTraining: (await importOriginal<typeof import("./trainingStats")>()).countsAsTraining,
  calculateTrainingStats: vi.fn(),
  collectRecentMisses: vi.fn(),
  collectRecentSkips: vi.fn(),
  collectRecentWorkouts: vi.fn(),
  countCompletedThrough: (await importOriginal<typeof import("./trainingStats")>()).countCompletedThrough,
  getExerciseBreakdown: vi.fn(),
  getStructuredExerciseStats: vi.fn(),
}));
const realStats = await vi.importActual<typeof import("./trainingStats")>("./trainingStats");
vi.mock("../../storage", () => ({
  storage: {
    timeline: { getTimeline: vi.fn(), getUpcomingPlannedDays: vi.fn() },
    plans: { getActivePlan: vi.fn() },
    users: { getUser: vi.fn() },
    analytics: {
      getWorkoutLogsByDateRange: vi.fn(),
      getAllExerciseSetsWithDates: vi.fn(),
      getExerciseSetsForPersonalRecords: vi.fn(() => Promise.resolve([])),
      getDueSessionCount: vi.fn(() => Promise.resolve(0)),
      getDueSessionLogs: vi.fn(() => Promise.resolve([])),
      getExerciseLoadTags: vi.fn(),
    },
    mafTests: {
      listTestResults: vi.fn(),
      listWorkoutAnalysis: vi.fn(),
      countTestResults: vi.fn(),
      getWorkoutDates: vi.fn(),
    },
    timelineAnnotations: { list: vi.fn() },
    athleteFacts: { listActive: vi.fn() },
  },
}));

const USER_ID = "user-1";
const TODAY = "2026-06-15";
const LOAD_START = "2026-04-06"; // TODAY - 70 days

const statsMock = vi.mocked(calculateTrainingStats);
const breakdownMock = vi.mocked(getExerciseBreakdown);
const recentMock = vi.mocked(collectRecentWorkouts);
const structuredMock = vi.mocked(getStructuredExerciseStats);
const streakMock = vi.mocked(calculateStreak);
const rpeMock = vi.mocked(computeRpeTrend);
const gapsMock = vi.mocked(computeExerciseGaps);
const flagsMock = vi.mocked(computeProgressionFlags);
const weekMock = vi.mocked(computeCurrentWeek);
const phaseMock = vi.mocked(computePlanPhase);
const volumeMock = vi.mocked(computeWeeklyVolume);
const loadMock = vi.mocked(calculateTrainingLoad);
const decideMock = vi.mocked(decideTrainingState);
const mafMock = vi.mocked(summarizeMafTrend);
const nutritionMock = vi.mocked(buildNutritionTrainingContext);
const nextSessionFuellingMock = vi.mocked(buildNextSessionFuelling);

function makeStats(overrides: Record<string, unknown> = {}) {
  return {
    completedWorkouts: 0,
    plannedWorkouts: 0,
    missedWorkouts: 0,
    skippedWorkouts: 0,
    letGoWorkouts: 0,
    totalWorkouts: 0,
    completionRate: 0,
    completedDates: new Set<string>(),
    ...overrides,
  };
}

function makeRpe(overrides: Record<string, unknown> = {}) {
  return {
    rpeTrend: "insufficient_data",
    fatigueFlag: false,
    undertrainingFlag: false,
    ...overrides,
  } as ReturnType<typeof computeRpeTrend>;
}

function makeDecision(overrides: Record<string, unknown> = {}) {
  return {
    phase: "aerobic_base",
    allowedWorkoutTypes: ["easy_aerobic"],
    intensityPermitted: true,
    rationaleCodes: [],
    ...overrides,
  } as ReturnType<typeof decideTrainingState>;
}

function makeUser(overrides: Record<string, unknown> = {}) {
  return { weeklyGoal: 0, ...overrides } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));

  statsMock.mockReturnValue(makeStats());
  breakdownMock.mockReturnValue({});
  recentMock.mockReturnValue([]);
  vi.mocked(collectRecentSkips).mockReturnValue([]);
  structuredMock.mockReturnValue(undefined);
  streakMock.mockReturnValue(0);
  rpeMock.mockReturnValue(makeRpe());
  gapsMock.mockReturnValue([]);
  flagsMock.mockReturnValue([]);
  weekMock.mockReturnValue(1);
  phaseMock.mockReturnValue(undefined);
  volumeMock.mockReturnValue({
    thisWeekCompleted: 0,
    lastWeekCompleted: 0,
    goal: 3,
    trend: "stable",
  });
  loadMock.mockReturnValue({ overview: { zone: "sweet_spot" } } as never);
  decideMock.mockReturnValue(makeDecision());
  mafMock.mockReturnValue({ testCount: 2 } as never);
  nutritionMock.mockResolvedValue(undefined);

  vi.mocked(storage.timeline.getTimeline).mockResolvedValue([]);
  vi.mocked(storage.timeline.getUpcomingPlannedDays).mockResolvedValue([]);
  vi.mocked(storage.plans.getActivePlan).mockResolvedValue(null as never);
  vi.mocked(storage.users.getUser).mockResolvedValue(makeUser());
  vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
  vi.mocked(storage.analytics.getAllExerciseSetsWithDates).mockResolvedValue([]);
  vi.mocked(storage.analytics.getExerciseLoadTags).mockResolvedValue([]);
  vi.mocked(storage.mafTests.listTestResults).mockResolvedValue([]);
  vi.mocked(storage.mafTests.listWorkoutAnalysis).mockResolvedValue([]);
  vi.mocked(storage.mafTests.countTestResults).mockResolvedValue(0);
  vi.mocked(storage.mafTests.getWorkoutDates).mockResolvedValue({});
  vi.mocked(storage.timelineAnnotations.list).mockResolvedValue([]);
  vi.mocked(storage.athleteFacts.listActive).mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("buildTrainingContext", () => {
  it("passes through the core training stats and computed fields", async () => {
    statsMock.mockReturnValue(
      makeStats({ totalWorkouts: 10, completedWorkouts: 7, completionRate: 70 }),
    );
    breakdownMock.mockReturnValue({ running: 3 });
    streakMock.mockReturnValue(5);
    structuredMock.mockReturnValue({ back_squat: { count: 2 } });

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx).toMatchObject({
      totalWorkouts: 10,
      completedWorkouts: 7,
      completionRate: 70,
      currentStreak: 5,
      exerciseBreakdown: { running: 3 },
      structuredExerciseStats: { back_squat: { count: 2 } },
    });
    expect(ctx.coachingInsights?.rpeTrend).toBe("insufficient_data");
    expect(ctx.coachingInsights?.decisionTree?.currentPhase).toBe("aerobic_base");
  });

  it("bounds the timeline read and uses a 70-day training-load window", async () => {
    await buildTrainingContext(USER_ID);

    expect(storage.timeline.getTimeline).toHaveBeenCalledWith(
      USER_ID,
      undefined,
      AI_CONTEXT_TIMELINE_LIMIT,
    );
    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith(
      USER_ID,
      LOAD_START,
      TODAY,
    );
    expect(storage.analytics.getAllExerciseSetsWithDates).toHaveBeenCalledWith(
      USER_ID,
      LOAD_START,
      TODAY,
    );
  });

  it("derives the active plan and its phase when a plan is active", async () => {
    vi.mocked(storage.plans.getActivePlan).mockResolvedValue({
      name: "12wk Build",
      totalWeeks: 12,
      startDate: "2026-05-01",
      goal: "sub-70",
    } as never);
    weekMock.mockReturnValue(3);
    phaseMock.mockReturnValue({ phaseLabel: "build" } as never);

    const ctx = await buildTrainingContext(USER_ID);

    expect(weekMock).toHaveBeenCalledWith("2026-05-01", 12, TODAY);
    expect(computePlanPhase).toHaveBeenCalledWith(12, 3);
    expect(ctx.activePlan).toEqual({
      name: "12wk Build",
      totalWeeks: 12,
      currentWeek: 3,
      goal: "sub-70",
    });
    expect(ctx.coachingInsights?.planPhase).toEqual({ phaseLabel: "build" });
  });

  it("anchors the plan week and station gaps on the athlete's date, not UTC's", async () => {
    // 03:00 UTC on the 15th is still the evening of the 14th in Los Angeles.
    // Both helpers used to fall back to the UTC date, so for a few hours each
    // night the coach reasoned about a different day than the load window did.
    vi.setSystemTime(new Date(`${TODAY}T03:00:00Z`));
    vi.mocked(storage.users.getUser).mockResolvedValue(
      makeUser({ userTimezone: "America/Los_Angeles" }),
    );
    vi.mocked(storage.plans.getActivePlan).mockResolvedValue({
      name: "12wk Build",
      totalWeeks: 12,
      startDate: "2026-05-01",
      goal: null,
    } as never);

    await buildTrainingContext(USER_ID);

    const athleteToday = "2026-06-14";
    expect(weekMock).toHaveBeenCalledWith("2026-05-01", 12, athleteToday);
    expect(gapsMock).toHaveBeenCalledWith(expect.any(Array), athleteToday, null);
  });

  it("omits the active plan and phase when none is active", async () => {
    vi.mocked(storage.plans.getActivePlan).mockResolvedValue(null as never);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.activePlan).toBeUndefined();
    expect(ctx.coachingInsights?.planPhase).toBeUndefined();
    expect(computeCurrentWeek).not.toHaveBeenCalled();
    expect(computePlanPhase).not.toHaveBeenCalled();
  });

  it("computes weekly volume only when a weekly goal is set", async () => {
    vi.mocked(storage.users.getUser).mockResolvedValue(makeUser({ weeklyGoal: 4 }));
    const ctx = await buildTrainingContext(USER_ID);
    expect(computeWeeklyVolume).toHaveBeenCalled();
    expect(ctx.coachingInsights?.weeklyVolume).toBeDefined();
  });

  it("skips weekly volume when the weekly goal is zero", async () => {
    vi.mocked(storage.users.getUser).mockResolvedValue(makeUser({ weeklyGoal: 0 }));
    const ctx = await buildTrainingContext(USER_ID);
    expect(computeWeeklyVolume).not.toHaveBeenCalled();
    expect(ctx.coachingInsights?.weeklyVolume).toBeUndefined();
  });

  it.each([
    ["rising", "declining"],
    ["falling", "improving"],
    ["stable", "flat"],
    ["insufficient_data", "insufficient_data"],
  ])("maps rpe trend %s to test-trend direction %s", async (trend, direction) => {
    rpeMock.mockReturnValue(makeRpe({ rpeTrend: trend }));
    await buildTrainingContext(USER_ID);
    expect(decideMock).toHaveBeenCalledWith(expect.objectContaining({ testTrend: { direction } }));
  });

  it("flags high soreness when the rpe fatigue flag is set", async () => {
    rpeMock.mockReturnValue(makeRpe({ fatigueFlag: true }));
    await buildTrainingContext(USER_ID);
    expect(decideMock).toHaveBeenCalledWith(
      expect.objectContaining({ recoveryMarkers: expect.objectContaining({ soreness: "high" }) }),
    );
  });

  it("counts workouts completed in the last seven days for the decision engine", async () => {
    recentMock.mockReturnValue([
      { date: "2026-06-14" },
      { date: "2026-06-10" },
      { date: "2026-06-01" }, // 14 days ago -> excluded
    ] as never);

    await buildTrainingContext(USER_ID);

    expect(decideMock).toHaveBeenCalledWith(
      expect.objectContaining({ latestWorkouts: expect.objectContaining({ completedLast7d: 2 }) }),
    );
  });

  // AI24 (CODEBASE_ANALYSIS_2026-10-03): the window was Date.now() against the
  // log date read as UTC midnight, so east of UTC this morning's session came
  // out a day in the future and was dropped.
  it("counts this morning's session for an athlete east of UTC", async () => {
    // 22:00 UTC on the 14th is already 08:00 on the 15th in Sydney.
    vi.setSystemTime(new Date("2026-06-14T22:00:00Z"));
    vi.mocked(storage.users.getUser).mockResolvedValue(
      makeUser({ userTimezone: "Australia/Sydney" }),
    );
    recentMock.mockReturnValue([{ date: "2026-06-15" }, { date: "2026-06-14" }] as never);

    await buildTrainingContext(USER_ID);

    expect(decideMock).toHaveBeenCalledWith(
      expect.objectContaining({ latestWorkouts: expect.objectContaining({ completedLast7d: 2 }) }),
    );
  });

  it("bounds the window to seven calendar days, today included", async () => {
    recentMock.mockReturnValue([
      { date: "2026-06-15" },
      { date: "2026-06-09" }, // today - 6 -> included
      { date: "2026-06-08" }, // today - 7 -> excluded
    ] as never);

    await buildTrainingContext(USER_ID);

    expect(decideMock).toHaveBeenCalledWith(
      expect.objectContaining({ latestWorkouts: expect.objectContaining({ completedLast7d: 2 }) }),
    );
  });

  it("logs a blocked-intensity line in a strict performance phase", async () => {
    decideMock.mockReturnValue(makeDecision({ phase: "performance", intensityPermitted: false }));

    await buildTrainingContext(USER_ID);

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: "strict_phase_intensity_blocked" }),
      expect.any(String),
    );
  });

  it("does not log the blocked-intensity line when intensity is permitted", async () => {
    decideMock.mockReturnValue(makeDecision({ phase: "performance", intensityPermitted: true }));
    await buildTrainingContext(USER_ID);
    const events = vi.mocked(logger.info).mock.calls.map((c) => (c[0] as { event?: string }).event);
    expect(events).not.toContain("strict_phase_intensity_blocked");
  });

  it("includes the MAF trend for MAF-method athletes", async () => {
    vi.mocked(storage.users.getUser).mockResolvedValue(makeUser({ trainingStyleId: "maf_method" }));
    const tests = [{ conditions: { workoutLogId: "w1" } }] as unknown as MafTestResult[];
    const analyses = [{ workoutLogId: "w2" }] as unknown as MafWorkoutAnalysis[];
    const workoutDates = { w1: "2026-05-01", w2: "2026-05-08" };
    vi.mocked(storage.mafTests.listTestResults).mockResolvedValue(tests);
    vi.mocked(storage.mafTests.listWorkoutAnalysis).mockResolvedValue(analyses);
    vi.mocked(storage.mafTests.getWorkoutDates).mockResolvedValue(workoutDates);

    const ctx = await buildTrainingContext(USER_ID);

    // Asserts the LIMIT, not just the user: the default was a silent 20, which
    // truncated both the count and the trend's history (audit M14).
    expect(storage.mafTests.listTestResults).toHaveBeenCalledWith(USER_ID, 200);
    expect(storage.mafTests.listWorkoutAnalysis).toHaveBeenCalledWith(USER_ID, 200);
    expect(storage.mafTests.countTestResults).toHaveBeenCalledWith(USER_ID);
    // Dated by the workouts the tests were tagged on, against the athlete's day.
    expect(storage.mafTests.getWorkoutDates).toHaveBeenCalledWith(USER_ID, ["w1", "w2"]);
    expect(summarizeMafTrend).toHaveBeenCalledWith(tests, analyses, TODAY, {
      totalTestCount: 0,
      workoutDates,
    });
    expect(ctx.mafTrend).toEqual({ testCount: 2 });
  });

  it("omits the MAF trend and skips the reads for non-MAF athletes", async () => {
    vi.mocked(storage.users.getUser).mockResolvedValue(makeUser({ trainingStyleId: "hyrox" }));

    const ctx = await buildTrainingContext(USER_ID);

    expect(storage.mafTests.listTestResults).not.toHaveBeenCalled();
    expect(ctx.mafTrend).toBeUndefined();
  });

  it("omits nutrition when the nutrition builder returns undefined", async () => {
    nutritionMock.mockResolvedValue(undefined);

    const ctx = await buildTrainingContext(USER_ID);

    expect(buildNutritionTrainingContext).toHaveBeenCalledWith(USER_ID);
    expect(ctx).not.toHaveProperty("nutrition");
  });

  it("includes the nutrition slice when the builder returns one", async () => {
    const nutrition = {
      windowDays: 14,
      loggedDaysCount: 6,
      avgCalories: 2400,
      avgProteinG: 160,
      avgCarbG: 270,
      avgFatG: 78,
      highLoadDays: [],
      lowMicros: [],
    };
    nutritionMock.mockResolvedValue(nutrition);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.nutrition).toEqual(nutrition);
  });

  it("attaches the next-session fuelling target when nutrition and an upcoming day exist", async () => {
    const upcomingDay = { planDayId: "pd-1", date: "2026-06-16", focus: "Legs", mainWorkout: "Squats" };
    const fuelling = { date: "2026-06-16", focus: "Legs", preCarbG: 35 };
    nutritionMock.mockResolvedValue({ windowDays: 14, loggedDaysCount: 2 } as never);
    vi.mocked(storage.timeline.getUpcomingPlannedDays).mockResolvedValue([upcomingDay] as never);
    vi.mocked(storage.users.getUser).mockResolvedValue(makeUser({ bodyweightKg: 75 }));
    nextSessionFuellingMock.mockReturnValue(fuelling as never);

    const ctx = await buildTrainingContext(USER_ID);

    expect(buildNextSessionFuelling).toHaveBeenCalledWith(upcomingDay, 75, "km");
    expect(ctx.nutrition?.nextSessionFuelling).toEqual(fuelling);
  });

  it("fuels the next session, not the rest day before it", async () => {
    const restDay = { planDayId: "pd-1", date: "2026-06-16", focus: "Rest", mainWorkout: "Complete rest" };
    const session = { planDayId: "pd-2", date: "2026-06-17", focus: "Legs", mainWorkout: "Squats" };
    nutritionMock.mockResolvedValue({ windowDays: 14, loggedDaysCount: 2 } as never);
    vi.mocked(storage.timeline).getUpcomingPlannedDays.mockResolvedValue([
      restDay,
      session,
    ] as never);

    await buildTrainingContext(USER_ID);

    expect(buildNextSessionFuelling).toHaveBeenCalledTimes(1);
    expect(nextSessionFuellingMock.mock.calls[0]?.[0]).toBe(session);
  });

  it("gives no next-session fuelling with only rest days ahead", async () => {
    nutritionMock.mockResolvedValue({ windowDays: 14, loggedDaysCount: 2 } as never);
    vi.mocked(storage.timeline).getUpcomingPlannedDays.mockResolvedValue([
      { planDayId: "pd-1", date: "2026-06-16", focus: "Rest", mainWorkout: "Complete rest" },
    ] as never);

    await buildTrainingContext(USER_ID);

    expect(buildNextSessionFuelling).not.toHaveBeenCalled();
  });

  it("skips next-session fuelling when the nutrition slice is absent", async () => {
    nutritionMock.mockResolvedValue(undefined);
    vi.mocked(storage.timeline.getUpcomingPlannedDays).mockResolvedValue([
      { planDayId: "pd-1", date: "2026-06-16", focus: "Legs", mainWorkout: "Squats" },
    ] as never);

    await buildTrainingContext(USER_ID);

    expect(buildNextSessionFuelling).not.toHaveBeenCalled();
  });

  it("includes unit preferences only when the user has them", async () => {
    vi.mocked(storage.users.getUser).mockResolvedValue(
      makeUser({ weightUnit: "lbs", distanceUnit: "miles", mafHr: 135 }),
    );
    const ctx = await buildTrainingContext(USER_ID);
    expect(ctx.weightUnit).toBe("lbs");
    expect(ctx.distanceUnit).toBe("miles");
    expect(ctx.mafHr).toBe(135);
  });

  // Tech debt #50: the context used to omit an unset preference, and each
  // prompt renderer then guessed kg on its own. It now carries the resolved
  // column defaults, so the renderers are told rather than left to guess.
  it("defaults mafHr to null and resolves absent unit preferences to kg and km", async () => {
    const ctx = await buildTrainingContext(USER_ID);
    expect(ctx.mafHr).toBeNull();
    expect(ctx.weightUnit).toBe("kg");
    expect(ctx.distanceUnit).toBe("km");
  });

  it("caps recent workouts at ten", async () => {
    recentMock.mockReturnValue(
      Array.from({ length: 12 }, (_, i) => ({
        date: `2026-06-${String(i + 1).padStart(2, "0")}`,
      })) as never,
    );
    const ctx = await buildTrainingContext(USER_ID);
    expect(ctx.recentWorkouts).toHaveLength(10);
  });

  it("maps upcoming planned days, including exercise details when present", async () => {
    vi.mocked(storage.timeline.getUpcomingPlannedDays).mockResolvedValue([
      {
        planDayId: "pd-1",
        date: "2026-06-16",
        focus: "Legs",
        mainWorkout: "Squats",
        accessory: null,
        notes: null,
        aiSource: null,
        aiRationale: null,
        aiNoteUpdatedAt: null,
        aiInputsUsed: null,
        exerciseSets: [{ exerciseName: "back_squat", setNumber: 1, reps: 5, sortOrder: 0 }],
      },
    ] as never);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.upcomingWorkouts?.[0]).toMatchObject({ planDayId: "pd-1", focus: "Legs" });
    expect(ctx.upcomingWorkouts?.[0].exerciseDetails).toEqual([
      {
        exerciseName: "back_squat",
        customLabel: undefined,
        category: undefined,
        setNumber: 1,
        reps: 5,
        weight: undefined,
        distance: undefined,
        time: undefined,
        notes: undefined,
        sortOrder: 0,
      },
    ]);
  });

  it("builds the exercise-selection brief from the plan goal, training sets and upcoming days", async () => {
    vi.mocked(storage.plans).getActivePlan.mockResolvedValue({
      name: "Strength block",
      totalWeeks: 8,
      startDate: "2026-06-01",
      goal: "Get stronger",
    } as never);
    vi.mocked(storage.users).getUser.mockResolvedValue(
      makeUser({ trainingConstraints: "no barbell at home", weightUnit: "kg" }),
    );
    // A walk is load, not an exercise habit: its sets must not become a staple.
    vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mockResolvedValue([
      { id: "log-a", date: "2026-06-05", countsAsTraining: true },
      { id: "log-b", date: "2026-06-10", countsAsTraining: true },
      { id: "log-walk", date: "2026-06-11", countsAsTraining: false },
      { id: "log-walk-2", date: "2026-06-12", countsAsTraining: false },
    ] as never);
    vi.mocked(storage.analytics).getAllExerciseSetsWithDates.mockResolvedValue([
      { workoutLogId: "log-a", date: "2026-06-05", exerciseName: "goblet_squat", reps: 10, weight: 24, weightUnit: "kg" },
      { workoutLogId: "log-b", date: "2026-06-10", exerciseName: "goblet_squat", reps: 10, weight: 26, weightUnit: "kg" },
      { workoutLogId: "log-walk", date: "2026-06-11", exerciseName: "walking", distance: 3000, distanceUnit: "m" },
      { workoutLogId: "log-walk-2", date: "2026-06-12", exerciseName: "walking", distance: 3000, distanceUnit: "m" },
    ] as never);
    vi.mocked(storage.timeline).getUpcomingPlannedDays.mockResolvedValue([
      { planDayId: "pd-1", date: "2026-06-16", focus: "Legs", mainWorkout: "", exerciseSets: [{ exerciseName: "goblet_squat", plannedWeight: 26 }] },
      { planDayId: "pd-2", date: "2026-06-18", focus: "Push", mainWorkout: "", exerciseSets: [{ exerciseName: "push_up" }] },
    ] as never);
    // The rest of the plan sits in the timeline window too, none of it done (AI11).
    vi.mocked(storage.timeline).getTimeline.mockResolvedValue(makeTimelineDays(30, "planned", "2026-06-16", 1) as never);
    statsMock.mockImplementation((timeline) => realStats.calculateTrainingStats(timeline));

    const ctx = await buildTrainingContext(USER_ID);

    const brief = ctx.exerciseSelection;
    expect(brief?.lens).toBe("strength");
    expect(brief?.staples.map((staple) => staple.exercise)).toEqual(["goblet_squat"]);
    expect(brief?.unavailableEquipment).toEqual(["barbell"]);
    // The athlete's own squat carries the slot; the barbell defaults for the
    // rest give way to what their constraints allow, and with no completed
    // workouts on record they are coached as a beginner (lat pulldown, not
    // pull-ups).
    expect(brief?.experienceLevel).toBe("beginner");
    expect(brief?.primaryLifts.map((lift) => lift.exercise)).toEqual([
      "goblet_squat",
      "romanian_deadlift",
      "dumbbell_bench_press",
      "seated_dumbbell_press",
      "lat_pulldown",
    ]);
    expect(brief?.upcomingShape?.setsByGroup.get("squat")).toBe(1);
    expect(brief?.upcomingShape?.setsByGroup.get("push")).toBe(1);
  });

  it("falls back to the planned prescription in upcoming exercise details", async () => {
    vi.mocked(storage.timeline.getUpcomingPlannedDays).mockResolvedValue([
      {
        planDayId: "pd-1",
        date: "2026-06-16",
        focus: "Legs",
        mainWorkout: "Squats",
        exerciseSets: [
          // Plan-day sets carry the prescription in planned*; actuals are null
          // until the workout is logged.
          { exerciseName: "back_squat", setNumber: 1, reps: null, plannedReps: 5, weight: null, plannedWeight: 100, weightUnit: "kg", sortOrder: 0 },
        ],
      },
    ] as never);

    const ctx = await buildTrainingContext(USER_ID);

    // The stamp rides along, so the prompt shows the prescription in the
    // athlete's current unit rather than this raw number (AI9).
    expect(ctx.upcomingWorkouts?.[0].exerciseDetails?.[0]).toMatchObject({
      reps: 5,
      weight: 100,
      weightUnit: "kg",
    });
  });

  it("builds the structured exercise stats in the athlete's units (AI9)", async () => {
    vi.mocked(storage.users).getUser.mockResolvedValue(
      makeUser({ weightUnit: "lbs", distanceUnit: "miles" }),
    );

    await buildTrainingContext(USER_ID);

    expect(structuredMock).toHaveBeenCalledWith(expect.any(Array), { weightUnit: "lbs", distanceUnit: "miles" });
  });

  it("omits exercise details for upcoming days without exercise sets", async () => {
    vi.mocked(storage.timeline.getUpcomingPlannedDays).mockResolvedValue([
      {
        planDayId: "pd-2",
        date: "2026-06-17",
        focus: "Rest",
        mainWorkout: "",
        accessory: null,
        notes: null,
        aiSource: null,
        aiRationale: null,
        aiNoteUpdatedAt: null,
        aiInputsUsed: null,
        exerciseSets: [],
      },
    ] as never);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.upcomingWorkouts?.[0]).not.toHaveProperty("exerciseDetails");
  });

  it("treats a wholly missing exerciseSets field as no exercise details", async () => {
    vi.mocked(storage.timeline.getUpcomingPlannedDays).mockResolvedValue([
      { planDayId: "pd-3", date: "2026-06-18", focus: "Rest", mainWorkout: "" },
    ] as never);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.upcomingWorkouts?.[0]).not.toHaveProperty("exerciseDetails");
  });

  it("falls back to defaults when the active plan has a null goal and no computed week", async () => {
    vi.mocked(storage.plans.getActivePlan).mockResolvedValue({
      name: "Plan",
      totalWeeks: 8,
      startDate: "2026-05-01",
      goal: null,
    } as never);
    weekMock.mockReturnValue(undefined as never);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.activePlan).toEqual({
      name: "Plan",
      totalWeeks: 8,
      currentWeek: undefined,
      goal: undefined,
    });
    expect(computePlanPhase).toHaveBeenCalledWith(8, 1); // currentWeek ?? 1
  });

  it("tolerates a missing user record", async () => {
    vi.mocked(storage.users.getUser).mockResolvedValue(undefined);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.mafHr).toBeNull();
    expect(ctx.weeklyGoal).toBeUndefined();
    expect(ctx.weightUnit).toBe("kg");
    expect(computeWeeklyVolume).not.toHaveBeenCalled();
    expect(storage.mafTests.listTestResults).not.toHaveBeenCalled();
  });

  /** The same history for the 70-day read and the all-time one. */
  function mockLoggedSets(sets: readonly Record<string, unknown>[], older: typeof sets = []) {
    vi.mocked(storage.analytics).getAllExerciseSetsWithDates.mockResolvedValue(sets as never);
    vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mockResolvedValue([
      ...sets,
      ...older,
    ] as never);
  }

  it("derives recent personal records and PRs-this-week from the logged sets", async () => {
    mockLoggedSets([
      {
        exerciseName: "back_squat",
        category: "strength",
        weight: 100,
        reps: 5,
        workoutLogId: "w1",
        // TODAY is Monday 2026-06-15. This was 2026-06-14 — a Sunday, i.e. LAST
        // calendar week — and still counted, because the window was
        // `today-7 … today` inclusive of both ends: eight days (audit M3).
        // "This week" is now the athlete's Monday-anchored week, matching the
        // weekly volume, the review and the email.
        date: "2026-06-15",
      },
    ]);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.coachingInsights?.personalRecords).toEqual([
      { exercise: "back squat", metric: "e1rm", display: "e1RM 116.7kg" },
    ]);
    // maxWeight + estimated1RM both landed this week.
    expect(ctx.coachingInsights?.prsThisWeek).toBe(2);
  });

  it("does not call this week's best a record when an older one beats it", async () => {
    const squat = { exerciseName: "back_squat", category: "strength", reps: 1 };
    const row = { exerciseName: "sled_push", category: "functional", distance: 50 };
    mockLoggedSets(
      [
        { ...squat, weight: 120, workoutLogId: "w2", date: TODAY },
        { ...row, workoutLogId: "w2", date: TODAY },
      ],
      [
        // Five months ago: outside the 70 days the coach otherwise reads.
        { ...squat, weight: 140, workoutLogId: "w1", date: "2026-01-12" },
        { ...row, distance: 25, workoutLogId: "w1", date: "2026-01-12" },
      ],
    );

    const insights = (await buildTrainingContext(USER_ID)).coachingInsights;

    expect(insights?.personalRecords).toEqual([
      {
        exercise: "back squat",
        metric: "weight",
        display: "max weight 120kg (all-time 140kg, 2026-01-12)",
      },
      { exercise: "sled push", metric: "distance", display: "max distance 50m" },
    ]);
    // The longer sled push is the one new record; the squat is none.
    expect(insights?.prsThisWeek).toBe(1);
    expect(
      vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mock.calls,
    ).toContainEqual([USER_ID, undefined, TODAY, { onlyTraining: true }]);
  });

  it("excludes a record set in the previous calendar week from PRs-this-week", async () => {
    mockLoggedSets([
      {
        exerciseName: "back_squat",
        category: "strength",
        weight: 100,
        reps: 5,
        workoutLogId: "w1",
        date: "2026-06-14", // Sunday: last week, though only one day ago.
      },
    ]);

    const ctx = await buildTrainingContext(USER_ID);

    // Still a personal record — just not one set THIS week.
    expect(ctx.coachingInsights?.personalRecords).toHaveLength(1);
    expect(ctx.coachingInsights?.prsThisWeek).toBeUndefined();
  });

  describe("plan compliance", () => {
    const mockDue = (count: number, ...donePct: number[]) => {
      vi.mocked(storage.analytics).getDueSessionCount.mockResolvedValueOnce(count);
      vi.mocked(storage.analytics).getDueSessionLogs.mockResolvedValueOnce(
        donePct.map((compliancePct, i) => ({ planDayId: `pd-${i}`, compliancePct })),
      );
    };

    it("is measured over the sessions that were due, not the ones logged", async () => {
      mockDue(10, 100, 100);

      const ctx = await buildTrainingContext(USER_ID);

      // Two done of ten: it read as 100%.
      expect(ctx.coachingInsights?.compliance).toEqual({
        avgPct: 20,
        dueSessions: 10,
        windowDays: 70,
      });
      // Both sides go by the same sessions, and one still open today is not due.
      const window = [USER_ID, LOAD_START, TODAY, "2026-06-14"];
      const analytics = vi.mocked(storage.analytics);
      expect(analytics.getDueSessionCount.mock.calls).toContainEqual(window);
      expect(analytics.getDueSessionLogs.mock.calls).toContainEqual(window);
    });

    // Work beside the plan, on a rest day or on a session not yet due hid a
    // missed session from the coach.
    it("reads only the logs on those sessions, not every log of the window", async () => {
      mockDue(4, 100, 100, 100);
      vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mockResolvedValue([
        { planDayId: "pd-rest", compliancePct: null, focus: "Easy Run", mainWorkout: "5 km" },
      ] as never);

      const { coachingInsights } = await buildTrainingContext(USER_ID);

      expect(coachingInsights?.compliance?.avgPct).toBe(75);
    });

    it("says nothing without a plan, or in its first days", async () => {
      expect((await buildTrainingContext(USER_ID)).coachingInsights?.compliance).toBeUndefined();
      mockDue(2, 60);
      expect((await buildTrainingContext(USER_ID)).coachingInsights?.compliance).toBeUndefined();
    });
  });

  it("attaches deterministic race readiness derived from TSB without calling the AI predictor", async () => {
    loadMock.mockReturnValue({ overview: { zone: "sweet_spot", tsb: 18 } } as never);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.coachingInsights?.raceReadiness?.status).toBe("peaked");
    expect(ctx.coachingInsights?.raceReadiness?.tsb).toBe(18);
  });

  it("omits race readiness when TSB is unavailable", async () => {
    loadMock.mockReturnValue({ overview: { zone: "sweet_spot", tsb: null } } as never);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.coachingInsights?.raceReadiness).toBeUndefined();
  });

  it("attaches load by body system from the training sessions, as the Analytics card does", async () => {
    vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mockResolvedValue([
      { id: "run", date: "2026-06-14", focus: "Run", mainWorkout: "", duration: 30, rpe: 5, countsAsTraining: true },
      // A walk the athlete does not count as training stays out, like the card.
      { id: "walk", date: "2026-06-14", focus: "Walk", mainWorkout: "", duration: 60, rpe: 2, countsAsTraining: false },
    ] as never);

    const ctx = await buildTrainingContext(USER_ID);

    const bodySystems = ctx.coachingInsights?.bodySystemLoad;
    expect(bodySystems?.asOf).toBe(TODAY);
    expect(bodySystems?.sessionCount).toBe(1);
    // The run alone: 30 min × RPE 5 on the heart and lungs.
    expect(bodySystems?.systems[0]).toMatchObject({ system: "aerobic", current: 150 });
  });

  it("omits load by body system when no system carries any load", async () => {
    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.coachingInsights?.bodySystemLoad).toBeUndefined();
  });
});

describe("buildTrainingContext declared absences", () => {
  function annotation(overrides: Record<string, unknown> = {}) {
    return {
      id: "ann-1",
      userId: USER_ID,
      startDate: "2026-06-10",
      endDate: "2026-06-20",
      type: "injury",
      note: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    } as never;
  }

  it("carries the athlete's standing constraints through from their profile", async () => {
    vi.mocked(storage.users.getUser).mockResolvedValue(
      makeUser({ trainingConstraints: "No sled at my gym." }),
    );

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.trainingConstraints).toBe("No sled at my gym.");
  });

  it("reports empty rather than absent for an athlete who has declared nothing", async () => {
    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.trainingConstraints).toBeNull();
    expect(ctx.absences).toEqual([]);
    expect(ctx.athleteFacts).toEqual([]);
  });

  it("carries the athlete card's active facts at the top level, out of the persisted insights", async () => {
    vi.mocked(storage.athleteFacts.listActive).mockResolvedValue([
      {
        id: "fact-1",
        userId: USER_ID,
        fact: "No sled at my gym",
        dedupeKey: "no sled at my gym",
        category: "equipment",
        source: "athlete",
        active: true,
        reviewOn: "2026-09-13",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const ctx = await buildTrainingContext(USER_ID);

    expect(storage.athleteFacts.listActive).toHaveBeenCalledWith(USER_ID);
    expect(ctx.athleteFacts).toEqual([{ fact: "No sled at my gym", category: "equipment", reviewOn: "2026-09-13" }]);
    // coachingInsights is flattened into plan_days.ai_inputs_used; athlete free text stays out of it.
    expect(JSON.stringify(ctx.coachingInsights)).not.toContain("No sled");
  });

  it("rules stations out of the gaps by the note and the card together (spec §5.1)", async () => {
    vi.mocked(storage.users).getUser.mockResolvedValue(makeUser({ trainingConstraints: "Bad left knee." }));
    vi.mocked(storage.athleteFacts.listActive).mockResolvedValue([
      {
        id: "fact-1",
        userId: USER_ID,
        fact: "No sled at my gym",
        dedupeKey: "no sled at my gym",
        category: "equipment",
        source: "athlete",
        active: true,
        reviewOn: "2026-09-13",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    await buildTrainingContext(USER_ID);

    expect(gapsMock).toHaveBeenCalledWith(expect.any(Array), expect.any(String), "Bad left knee.\nNo sled at my gym");
  });

  it("marks a range covering today as active, and flags the medical ones", async () => {
    // TODAY is 2026-06-15.
    vi.mocked(storage.timelineAnnotations.list).mockResolvedValue([
      annotation({ startDate: "2026-06-10", endDate: "2026-06-20", type: "injury" }),
      annotation({ id: "ann-2", startDate: "2026-06-01", endDate: "2026-06-05", type: "travel" }),
    ]);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.absences).toHaveLength(2);
    const injury = ctx.absences!.find((a) => a.type === "injury")!;
    const travel = ctx.absences!.find((a) => a.type === "travel")!;
    expect(injury.active).toBe(true);
    expect(injury.medical).toBe(true);
    expect(travel.active).toBe(false);
    expect(travel.medical).toBe(false);
  });

  it("keeps a long-running injury that started before the lookback window", async () => {
    // Overlap, not containment: this started 100 days ago and is STILL running,
    // which makes it the most important one to surface, not the least.
    vi.mocked(storage.timelineAnnotations.list).mockResolvedValue([
      annotation({ startDate: "2026-03-07", endDate: "2026-07-01" }),
    ]);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.absences).toHaveLength(1);
    expect(ctx.absences![0].active).toBe(true);
  });

  it("drops ranges that are wholly outside the window either side", async () => {
    vi.mocked(storage.timelineAnnotations.list).mockResolvedValue([
      annotation({ id: "old", startDate: "2025-01-01", endDate: "2025-01-10" }),
      annotation({ id: "far", startDate: "2027-01-01", endDate: "2027-01-10" }),
    ]);

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.absences).toEqual([]);
  });

  it("caps how many absences reach the prompt, newest first", async () => {
    vi.mocked(storage.timelineAnnotations.list).mockResolvedValue(
      Array.from({ length: 12 }, (_, i) =>
        annotation({
          id: `ann-${i}`,
          startDate: `2026-06-${String(i + 1).padStart(2, "0")}`,
          endDate: `2026-06-${String(i + 1).padStart(2, "0")}`,
        }),
      ),
    );

    const ctx = await buildTrainingContext(USER_ID);

    expect(ctx.absences).toHaveLength(8);
    expect(ctx.absences![0].startDate).toBe("2026-06-12");
  });

  // The decision engine is mocked in this file, so these assert on what it is
  // ASKED — the wiring this change owns. That illnessFlag then produces a hard
  // recovery stop is the engine's own contract, covered in
  // trainingDecisionEngine.test.ts.
  function illnessFlagPassedToEngine(): boolean {
    return decideMock.mock.calls[0][0].recoveryMarkers.illnessFlag ?? false;
  }

  // Hardcoded false before this, so a declared injury or illness left the engine
  // happily permitting intensity.
  it.each([
    { name: "raises the recovery flag during a declared injury", type: "injury" },
    { name: "raises it for a declared illness too", type: "illness" },
  ])("$name", async ({ type }) => {
    vi.mocked(storage.timelineAnnotations.list).mockResolvedValue([
      annotation({ startDate: "2026-06-10", endDate: "2026-06-20", type }),
    ]);

    await buildTrainingContext(USER_ID);

    expect(illnessFlagPassedToEngine()).toBe(true);
  });

  it("does NOT raise it for travel or a planned rest block", async () => {
    // Being away from your gym is not a recovery state. Treating it as one
    // would drop the athlete into reset_repair for a business trip.
    vi.mocked(storage.timelineAnnotations.list).mockResolvedValue([
      annotation({ startDate: "2026-06-10", endDate: "2026-06-20", type: "travel" }),
      annotation({ id: "ann-2", startDate: "2026-06-12", endDate: "2026-06-18", type: "rest" }),
    ]);

    await buildTrainingContext(USER_ID);

    expect(illnessFlagPassedToEngine()).toBe(false);
  });

  it("does NOT raise it for an injury that has already ended", async () => {
    vi.mocked(storage.timelineAnnotations.list).mockResolvedValue([
      annotation({ startDate: "2026-05-01", endDate: "2026-05-10", type: "injury" }),
    ]);

    const ctx = await buildTrainingContext(USER_ID);

    // It still reaches the prompt as context for the dip, but it no longer gates.
    expect(ctx.absences).toHaveLength(1);
    expect(ctx.absences![0].active).toBe(false);
    expect(illnessFlagPassedToEngine()).toBe(false);
  });
});

describe("buildTrainingContext — the decision engine's safety gates get real inputs (audit H13)", () => {
  it("passes the athlete's real race date instead of hasRace: false", async () => {
    // raceContext was hardcoded { hasRace: false, daysToRace: null }, so
    // S3_RACE_WEEK and S4_RACE_SOON were unreachable — every race-proximity
    // protection was dead code while training_plans.race_date sat populated.
    vi.mocked(storage.plans.getActivePlan).mockResolvedValue({
      id: "p1",
      name: "Race block",
      totalWeeks: 12,
      currentWeek: 11,
      startDate: "2026-04-06",
      raceDate: "2026-06-19", // TODAY is 2026-06-15 → 4 days out
    } as never);

    await buildTrainingContext(USER_ID);

    expect(decideTrainingState).toHaveBeenCalledWith(
      expect.objectContaining({ raceContext: { hasRace: true, daysToRace: 4 } }),
    );
  });

  it("reports no race when the plan has no race date", async () => {
    vi.mocked(storage.plans.getActivePlan).mockResolvedValue({
      id: "p1",
      name: "Base block",
      totalWeeks: 12,
      currentWeek: 2,
      startDate: "2026-06-01",
      raceDate: null,
    } as never);

    await buildTrainingContext(USER_ID);

    expect(decideTrainingState).toHaveBeenCalledWith(
      expect.objectContaining({ raceContext: { hasRace: false, daysToRace: null } }),
    );
  });

  it("does not assert sleep quality the product never collects", async () => {
    await buildTrainingContext(USER_ID);

    const call = vi.mocked(decideTrainingState).mock.calls.at(-1)?.[0];
    expect(call?.recoveryMarkers).not.toHaveProperty("sleepQuality");
    expect(call?.recoveryMarkers).not.toHaveProperty("restingHrDelta");
  });
});
