import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { env } from "../env";
import { parseExercisesFromText } from "../gemini";
import { storage } from "../storage";
import { checkAiBudget } from "./aiUsageService";
import { invalidateAnalyticsCachesForUser } from "./analyticsRouteCache";
import { assignWorkoutPlanDay, createWorkoutAndScheduleCoaching, updateWorkout } from "./workoutService";
import { refreshDerivedStateAfterLoggedSetChange } from "./workoutService/loggedSetChange";
import { assignWorkoutPlanDayUseCase, createWorkout, updateWorkoutUseCase } from "./workoutUseCases";

vi.mock("../ai/providers", () => ({ isTextAiProviderConfigured: () => true }));
vi.mock("../gemini", () => ({ parseExercisesFromText: vi.fn() }));
vi.mock("../storage", () => ({
  storage: {
    users: { getUser: vi.fn() },
    plans: { ownsPlanDay: vi.fn() },
    analytics: { getExerciseSetsForPersonalRecords: vi.fn() },
  },
}));
vi.mock("./aiUsageService", () => ({ checkAiBudget: vi.fn() }));
vi.mock("./analyticsRouteCache", () => ({ invalidateAnalyticsCachesForUser: vi.fn() }));
vi.mock("./workoutService", () => ({
  createWorkoutAndScheduleCoaching: vi.fn(),
  updateWorkout: vi.fn(),
  assignWorkoutPlanDay: vi.fn(),
}));
vi.mock("./workoutService/loggedSetChange", () => ({ refreshDerivedStateAfterLoggedSetChange: vi.fn() }));

const USER_ID = "user-1";
const TEXT_ONLY = { date: "2026-10-01", focus: "Strength", mainWorkout: "5x5 back squat @ 100kg" };
const PARSED = [{ exerciseName: "back_squat", category: "strength", sets: [{ reps: 5, weight: 100 }] }];

// P15 (CODEBASE_ANALYSIS_2026-10-03): with the structured-write gate rolled
// back, a text-only create reaches this legacy parse. POST /workouts has no AI
// middleware, so the use case checks consent, budget and the kill switch.
describe("createWorkout legacy text parse", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.AI_FEATURES_ENABLED = "true";
    vi.mocked(storage.users.getUser).mockResolvedValue({ id: USER_ID, aiCoachEnabled: true, weightUnit: "kg", distanceUnit: "km" } as never);
    // clearAllMocks keeps implementations, so the own-plan-day case's `true`
    // would otherwise leak into later cases and skip their parse (#2334).
    vi.mocked(storage.plans.ownsPlanDay).mockResolvedValue(false);
    vi.mocked(checkAiBudget).mockResolvedValue({ allowed: true, warning: false, currentCostCents: 0, limitCents: 200 });
    vi.mocked(parseExercisesFromText).mockResolvedValue(PARSED as never);
    vi.mocked(createWorkoutAndScheduleCoaching).mockResolvedValue({ id: "w1", exerciseSets: [] } as never);
  });

  it("parses the text of an athlete who opted in and is within budget", async () => {
    await createWorkout({ userId: USER_ID, payload: TEXT_ONLY });

    expect(checkAiBudget).toHaveBeenCalledWith(USER_ID);
    expect(parseExercisesFromText).toHaveBeenCalledWith(TEXT_ONLY.mainWorkout, { weightUnit: "kg", distanceUnit: "km" }, undefined, USER_ID);
    expect(createWorkoutAndScheduleCoaching).toHaveBeenCalledWith(expect.objectContaining({ mainWorkout: TEXT_ONLY.mainWorkout }), PARSED, USER_ID, undefined);
  });

  it.each([
    ["has not opted in to AI", () => vi.mocked(storage.users.getUser).mockResolvedValue({ id: USER_ID, aiCoachEnabled: false } as never)],
    ["is over the daily AI budget", () => vi.mocked(checkAiBudget).mockResolvedValue({ allowed: false, warning: true, currentCostCents: 210, limitCents: 200, deniedBy: "user" })],
    ["cannot have the budget confirmed", () => vi.mocked(checkAiBudget).mockRejectedValue(new Error("db down"))],
    ["is on a deployment with AI switched off", () => { env.AI_FEATURES_ENABLED = "false"; }],
  ])("saves the text without an AI parse when the athlete %s", async (_case, arrange) => {
    arrange();

    await createWorkout({ userId: USER_ID, payload: TEXT_ONLY });

    expect(parseExercisesFromText).not.toHaveBeenCalled();
    expect(createWorkoutAndScheduleCoaching).toHaveBeenCalledWith(expect.objectContaining({ mainWorkout: TEXT_ONLY.mainWorkout }), undefined, USER_ID, undefined);
  });

  it("skips the parse for the athlete's own plan day, whose prescribed rows the log copies", async () => {
    vi.mocked(storage.plans.ownsPlanDay).mockResolvedValue(true);

    await createWorkout({ userId: USER_ID, payload: { ...TEXT_ONLY, planDayId: "own-day" } });

    expect(storage.plans.ownsPlanDay).toHaveBeenCalledWith("own-day", USER_ID);
    expect(parseExercisesFromText).not.toHaveBeenCalled();
  });

  it("parses the text when the planDayId is not the athlete's, since that link is dropped on save", async () => {
    vi.mocked(storage.plans.ownsPlanDay).mockResolvedValue(false);

    await createWorkout({ userId: USER_ID, payload: { ...TEXT_ONLY, planDayId: "someone-elses-day" } });

    expect(storage.plans.ownsPlanDay).toHaveBeenCalledWith("someone-elses-day", USER_ID);
    expect(parseExercisesFromText).toHaveBeenCalledWith(TEXT_ONLY.mainWorkout, { weightUnit: "kg", distanceUnit: "km" }, undefined, USER_ID);
    expect(createWorkoutAndScheduleCoaching).toHaveBeenCalledWith(expect.anything(), PARSED, USER_ID, undefined);
  });
});

// API field 11 (docs/mobile-shared-logic.md): a workout built from rows alone
// gets its text from the server, so the app doesn't copy the web's summary.
describe("createWorkout writes the text the athlete left out", () => {
  const ROWS = { date: "2026-10-01", focus: "Strength", exercises: PARSED };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createWorkoutAndScheduleCoaching).mockResolvedValue({ id: "w1", exerciseSets: [] } as never);
  });

  it.each([
    ["left out", undefined],
    ["blank", "  "],
  ])("summarises the exercises in the athlete's units when the text is %s", async (_case, mainWorkout) => {
    vi.mocked(storage.users.getUser).mockResolvedValue({ id: USER_ID, weightUnit: "lbs", distanceUnit: "miles" } as never);

    await createWorkout({ userId: USER_ID, payload: { ...ROWS, mainWorkout } });

    expect(createWorkoutAndScheduleCoaching).toHaveBeenCalledWith(
      expect.objectContaining({ mainWorkout: "Back Squat: 5 reps, 100lbs" }),
      PARSED,
      USER_ID,
      undefined,
    );
  });

  it.each([
    ["has no unit preferences stored", { id: USER_ID, weightUnit: null, distanceUnit: null }],
    ["has no user row", undefined],
  ])("summarises in kg and km when the athlete %s", async (_case, user) => {
    vi.mocked(storage.users.getUser).mockResolvedValue(user as never);
    const exercises = [...PARSED, { exerciseName: "easy_run", category: "running", sets: [{ distance: 5000 }] }];

    await createWorkout({ userId: USER_ID, payload: { ...ROWS, exercises } });

    expect(createWorkoutAndScheduleCoaching).toHaveBeenCalledWith(
      expect.objectContaining({ mainWorkout: "Back Squat: 5 reps, 100kg; Easy Run: 5000 m" }),
      exercises,
      USER_ID,
      undefined,
    );
  });

  it("keeps the athlete's own text, and leaves a workout without rows or text empty", async () => {
    await createWorkout({ userId: USER_ID, payload: { ...ROWS, mainWorkout: "Heavy singles" } });
    expect(createWorkoutAndScheduleCoaching).toHaveBeenLastCalledWith(expect.objectContaining({ mainWorkout: "Heavy singles" }), PARSED, USER_ID, undefined);

    await createWorkout({ userId: USER_ID, payload: { date: "2026-10-01", focus: "Run", planDayId: "d1" } });
    expect(createWorkoutAndScheduleCoaching).toHaveBeenLastCalledWith(expect.objectContaining({ mainWorkout: "" }), undefined, USER_ID, undefined);
  });

  // ⚡ Bolt: the date check, the summary text and the PR check share one read
  // of the user row; each used to issue its own getUser.
  it("reads the athlete's row once for the date check, the summary and the PR check", async () => {
    vi.mocked(storage.users).getUser.mockResolvedValue({ id: USER_ID, weightUnit: "kg", distanceUnit: "km" } as never);
    vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mockResolvedValue([] as never);
    vi.mocked(createWorkoutAndScheduleCoaching).mockResolvedValue({ id: "w1", date: "2026-10-01", exerciseSets: [{ id: "s1", workoutLogId: "w1", exerciseName: "back_squat", category: "strength", setNumber: 1, reps: 5, weight: 100 }] } as never);

    await createWorkout({ userId: USER_ID, payload: ROWS });

    expect(vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mock.calls.length).toBeGreaterThan(0);
    expect(vi.mocked(storage.users).getUser.mock.calls).toHaveLength(1);
  });

  // ⚡ Bolt: the PR check used to load the athlete's whole set history.
  it("checks for records against the history of the logged exercises only", async () => {
    const set = { workoutLogId: "w1", category: "strength", setNumber: 1, reps: 5, weightUnit: "kg" };
    const history = { ...set, workoutLogId: "w0", date: "2026-09-01", exerciseName: "back_squat", weight: 90 };
    vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mockResolvedValue([history] as never);
    vi.mocked(createWorkoutAndScheduleCoaching).mockResolvedValue({
      id: "w1",
      date: "2026-10-01",
      exerciseSets: [
        { ...set, exerciseName: "back_squat", weight: 95 },
        { ...set, exerciseName: "back_squat", weight: 100 },
        { ...set, exerciseName: "deadlift", weight: 140 },
      ],
    } as never);

    const created = await createWorkout({ userId: USER_ID, payload: ROWS });

    expect(vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mock.calls).toEqual([
      [USER_ID, undefined, undefined, { onlyTraining: true, exerciseNames: ["back_squat", "deadlift"] }],
    ]);
    expect(created).toMatchObject({
      newPersonalRecords: expect.arrayContaining([
        expect.objectContaining({ exerciseKey: "back_squat", metric: "maxWeight", value: 100, previousValue: 90 }),
      ]),
    });
  });
});

// D10 (CODEBASE_ANALYSIS_2026-10-03): the analytics routes cache an athlete's
// logs and sets for minutes; each write must drop them before it answers.
describe("workout use cases drop the athlete's cached analytics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createWorkoutAndScheduleCoaching).mockResolvedValue({ id: "w1", exerciseSets: [] } as never);
  });

  it("after a create", async () => {
    await createWorkout({ userId: USER_ID, payload: { ...TEXT_ONLY, exercises: PARSED } });

    expect(invalidateAnalyticsCachesForUser).toHaveBeenCalledWith(USER_ID);
  });

  it.each([
    ["an update", () => updateWorkoutUseCase({ userId: USER_ID, workoutId: "w1", payload: { notes: "felt good" } }), updateWorkout],
    ["a plan-day assignment", () => assignWorkoutPlanDayUseCase({ userId: USER_ID, workoutId: "w1", planDayId: "pd-1" }), assignWorkoutPlanDay],
  ] as const)("after %s that found the workout, and not after one that did not", async (_label, run, write) => {
    vi.mocked(write).mockResolvedValueOnce({ id: "w1" } as never);
    await run();
    expect(invalidateAnalyticsCachesForUser).toHaveBeenCalledWith(USER_ID);

    vi.clearAllMocks();
    vi.mocked(write).mockResolvedValueOnce(null);
    await run();
    expect(invalidateAnalyticsCachesForUser).not.toHaveBeenCalled();
  });
});

// C32 (CODEBASE_ANALYSIS_2026-10-03): a PATCH carrying `exercises` replaces
// every logged set, so it re-derives adherence and re-queues the coach like a
// single set edit does; a column-only PATCH leaves the sets, and both, alone.
describe("updateWorkoutUseCase re-derives what the replaced sets fed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(updateWorkout).mockResolvedValue({ id: "w1" } as never);
  });

  it("after a PATCH that replaces the sets", async () => {
    await updateWorkoutUseCase({ userId: USER_ID, workoutId: "w1", payload: { exercises: PARSED } });

    expect(refreshDerivedStateAfterLoggedSetChange).toHaveBeenCalledWith("w1", USER_ID);
  });

  it("not after a column-only PATCH, nor one that found no workout", async () => {
    await updateWorkoutUseCase({ userId: USER_ID, workoutId: "w1", payload: { notes: "felt good" } });
    vi.mocked(updateWorkout).mockResolvedValueOnce(null);
    await updateWorkoutUseCase({ userId: USER_ID, workoutId: "w1", payload: { exercises: PARSED } });

    expect(refreshDerivedStateAfterLoggedSetChange).not.toHaveBeenCalled();
  });
});

// CL70 (CODEBASE_ANALYSIS_2026-10-03): the future check ran in UTC, so "Move
// to tomorrow" on a logged workout failed for a UTC+N athlete until N o'clock.
describe("workout dates are held to the athlete's own tomorrow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    // 08:00 on Wednesday 7 Oct in Brisbane (UTC+10); 15:00 on the 6th in Los Angeles.
    vi.setSystemTime(new Date("2026-10-06T22:00:00Z"));
    vi.mocked(updateWorkout).mockResolvedValue({ id: "w1" } as never);
    vi.mocked(createWorkoutAndScheduleCoaching).mockResolvedValue({ id: "w1", exerciseSets: [] } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function athleteIn(userTimezone: string | null) {
    vi.mocked(storage.users.getUser).mockResolvedValue({ id: USER_ID, userTimezone } as never);
  }

  const move = (date: string) => updateWorkoutUseCase({ userId: USER_ID, workoutId: "w1", payload: { date } });

  it("moves a UTC+10 athlete's workout to their tomorrow first thing in the morning", async () => {
    athleteIn("Australia/Brisbane");

    await expect(move("2026-10-08")).resolves.toEqual({ id: "w1" });
    expect(vi.mocked(updateWorkout).mock.lastCall?.slice(0, 2)).toEqual(["w1", { date: "2026-10-08" }]);
  });

  it.each([
    ["a UTC+10 athlete", "Australia/Brisbane", "2026-10-09"],
    ["a UTC-7 athlete", "America/Los_Angeles", "2026-10-08"],
    ["an athlete with no stored timezone", null, "2026-10-08"],
  ])("refuses %s a date after their tomorrow", async (_label, timezone, date) => {
    athleteIn(timezone);

    await expect(move(date)).rejects.toMatchObject({ status: 400, message: "Workout date cannot be in the future" });
    expect(updateWorkout).not.toHaveBeenCalled();
  });

  it("applies the same bound to a new log", async () => {
    athleteIn("America/Los_Angeles");

    await expect(createWorkout({ userId: USER_ID, payload: { ...TEXT_ONLY, exercises: PARSED, date: "2026-10-08" } })).rejects.toMatchObject({ status: 400 });
    await createWorkout({ userId: USER_ID, payload: { ...TEXT_ONLY, exercises: PARSED, date: "2026-10-07" } });

    expect(createWorkoutAndScheduleCoaching).toHaveBeenCalledOnce();
  });

  it("leaves a PATCH without a date alone", async () => {
    await updateWorkoutUseCase({ userId: USER_ID, workoutId: "w1", payload: { notes: "felt good" } });

    expect(storage.users.getUser).not.toHaveBeenCalled();
    expect(updateWorkout).toHaveBeenCalled();
  });
});
