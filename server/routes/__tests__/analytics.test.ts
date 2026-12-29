import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../../db";
import { env } from "../../env";
import { calculateExerciseAnalytics, calculatePersonalRecords, calculateTrainingOverview } from "../../services/analyticsService";
import { assembleTrainingSummary } from "../../services/trainingSummaryService";
import { storage } from "../../storage";
import analyticsRouter, { _cacheForTesting, _prCacheForTesting, _workoutLogCacheForTesting, addCalendarDays, validDate } from "../analytics";
import { createTestApp, resetRouteTestState } from "./testUtils";

vi.mock("../../clerkAuth", async () => (await import("./testUtils")).mockClerkAuthModule());

vi.mock("../../types", async () => (await import("./testUtils")).mockTypesModule());

// Mock the storage functions.
// Every default is passed as vi.fn(impl) — not .mockResolvedValue() — so the
// vi.resetAllMocks() in beforeEach restores it instead of wiping it. A test's
// own mockResolvedValue/mockRejectedValue override therefore cannot leak into
// whichever test happens to run next (vitest shuffles order with
// --sequence.shuffle), and a route that reaches a method this test never
// stubbed still gets an empty, non-throwing result rather than `undefined`.
vi.mock("../../storage", () => ({
  storage: {
    analytics: {
      getExerciseLoadTags: vi.fn(async () => []),
      getAllExerciseSetsWithDates: vi.fn(async () => []),
      getExerciseSetsForPersonalRecords: vi.fn(async () => []),
      getWorkoutLogsByDateRange: vi.fn(async () => []),
      getPlanDaysByDateRange: vi.fn(async () => []),
      // Denominator for "Avg Adherence" (audit H10). Defaults to 0 so the
      // existing cases, which have no plan, keep exercising the no-plan path.
      getDueSessionCount: vi.fn(async () => 0),
      getDueSessionLogs: vi.fn(() => Promise.resolve([])),
    },
    users: {
      getUser: vi.fn(),
    },
    timeline: {
      getCompletedWorkoutDates: vi.fn(() => Promise.resolve(new Set<string>())),
    },
    timelineAnnotations: {
      list: vi.fn(async () => []),
    },
    weeklyReviews: {
      getIntents: vi.fn(async () => new Map()),
      setIntent: vi.fn(),
    },
  },
}));

vi.mock("../../db", () => ({
  db: {
    execute: vi.fn(),
  },
}));

vi.mock("../../services/trainingSummaryService", () => ({
  assembleTrainingSummary: vi.fn(),
}));

// Mock the analyticsService functions
vi.mock("../../services/analyticsService", async (importOriginal) => ({
  calculatePersonalRecords: vi.fn(),
  calculateExerciseAnalytics: vi.fn(),
  calculateTrainingOverview: vi.fn(),
  // Real: which sets a dated request judges its records on is the route's point.
  personalRecordsForPeriod: (
    await importOriginal<typeof import("../../services/analyticsService")>()
  ).personalRecordsForPeriod,
}));

describe("Analytics Routes", () => {
  let app: express.Express;

  beforeEach(async () => {
    await resetRouteTestState();
    // resetAllMocks (not clearAllMocks): clearAllMocks only drops call history,
    // leaving a mockResolvedValue/mockRejectedValue set by an earlier test
    // attached to the shared module mock. Under a shuffled test order that
    // leaked implementation (e.g. the "500 when storage throws" cases'
    // mockRejectedValue on getExerciseSetsForPersonalRecords) surfaced in a
    // later test that never stubs that method itself.
    vi.resetAllMocks();
    env.INTERNAL_ANALYTICS_SECRET = "internal-secret";
    _cacheForTesting.clear();
    _prCacheForTesting.clear();
    _workoutLogCacheForTesting.clear();
    vi.mocked(storage.users.getUser).mockResolvedValue({ weeklyGoal: 5 });
    vi.mocked(storage.analytics.getExerciseLoadTags).mockResolvedValue([]);
    app = createTestApp(analyticsRouter);
  });

  describe("GET /api/v1/training-overview/summary", () => {
    it("returns the bounded home summary for the authenticated user (P4)", async () => {
      const summary = {
        currentStreak: 2,
        weeklyCompletedWorkouts: 1,
        weeklyGoal: 5,
        stationCoverage: [],
        coverageLookbackDays: 180,
      };
      vi.mocked(assembleTrainingSummary).mockResolvedValue(summary);

      const response = await request(app).get("/api/v1/training-overview/summary");

      expect(response.status).toBe(200);
      expect(response.body).toEqual(summary);
      expect(assembleTrainingSummary).toHaveBeenCalledWith("test_user_id");
      expect(calculateTrainingOverview).not.toHaveBeenCalled();
    });
  });

  describe("addCalendarDays", () => {
    it("should add days to a date string", () => {
      expect(addCalendarDays("2024-05-15", 5)).toBe("2024-05-20");
    });

    it("should subtract days from a date string", () => {
      expect(addCalendarDays("2024-05-15", -5)).toBe("2024-05-10");
    });

    it("should handle month boundaries", () => {
      expect(addCalendarDays("2024-05-31", 1)).toBe("2024-06-01");
      expect(addCalendarDays("2024-05-01", -1)).toBe("2024-04-30");
    });

    it("should handle leap years", () => {
      expect(addCalendarDays("2024-02-28", 1)).toBe("2024-02-29");
      expect(addCalendarDays("2024-02-29", 1)).toBe("2024-03-01");
    });

    it("should handle year boundaries", () => {
      expect(addCalendarDays("2024-12-31", 1)).toBe("2025-01-01");
      expect(addCalendarDays("2025-01-01", -1)).toBe("2024-12-31");
    });
  });

  describe("validDate", () => {
    it("should return undefined for falsy values", () => {
      expect(validDate(undefined)).toBeUndefined();
      expect(validDate(null)).toBeUndefined();
      expect(validDate("")).toBeUndefined();
    });

    it("should return undefined for invalid date strings", () => {
      expect(validDate("not-a-date")).toBeUndefined();
      expect(validDate("12/12/2024")).toBeUndefined();
    });

    it("should return the date string for valid date strings", () => {
      expect(validDate("2024-01-01")).toBe("2024-01-01");
      expect(validDate("2024-12-31")).toBe("2024-12-31");
    });
  });

  const testInvalidDates = (endpoint: string) => {
    it("should return 400 for invalid from date", async () => {
      const response = await request(app).get(`${endpoint}?from=invalid-date`);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: "Invalid 'from' date format", code: "BAD_REQUEST" });
    });

    it("should return 400 for invalid to date", async () => {
      const response = await request(app).get(`${endpoint}?to=invalid-date`);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: "Invalid 'to' date format", code: "BAD_REQUEST" });
    });
  };

  const testEndpoint = (endpoint: string, mockMethod: ReturnType<typeof vi.fn>, expectedBody: Record<string, unknown>, storageMethod: ReturnType<typeof vi.fn>) => {
    describe(`GET ${endpoint}`, () => {
      it("should return analytics for a user, computed in the athlete's current units", async () => {
        vi.mocked(storageMethod).mockResolvedValue([
          { id: "set1", exerciseName: "Test", weight: "100", reps: 10 }
        ]);
        // The route reads preferences per request so a unit switch shows on
        // the next call instead of after the sets cache's TTL (audit L4).
        vi.mocked(storage.users.getUser).mockResolvedValue({ id: "test_user_id", weightUnit: "lbs", distanceUnit: "miles" } as never);

        vi.mocked(mockMethod).mockReturnValue(expectedBody);

        const response = await request(app).get(endpoint);

        expect(response.status).toBe(200);
        expect(storageMethod).toHaveBeenCalledWith("test_user_id", undefined, undefined, {
          onlyTraining: true,
        });
        expect(mockMethod).toHaveBeenCalledWith(
          [expect.objectContaining({ id: "set1", exerciseName: "Test", weight: "100", reps: 10 })],
          { weightUnit: "lbs", distanceUnit: "miles" },
        );
        expect(response.body).toEqual(expectedBody);
      });

      it("should handle from and to date queries properly", async () => {
        vi.mocked(storageMethod).mockResolvedValue([]);
        vi.mocked(mockMethod).mockReturnValue({});

        const response = await request(app).get(`${endpoint}?from=2024-01-01&to=2024-12-31`);

        expect(response.status).toBe(200);
        expect(storageMethod).toHaveBeenCalledWith("test_user_id", "2024-01-01", "2024-12-31", {
          onlyTraining: true,
        });
      });

      it("clamps a future 'to' date to today", async () => {
        vi.mocked(storageMethod).mockResolvedValue([]);
        vi.mocked(mockMethod).mockReturnValue({});
        // A distant future "to" should be silently clamped rather than
        // flowing through to the DB (otherwise users get an empty page).
        const response = await request(app).get(`${endpoint}?from=2020-01-01&to=2099-12-31`);

        expect(response.status).toBe(200);
        const call = vi.mocked(storageMethod).mock.calls[0];
        expect(call[0]).toBe("test_user_id");
        expect(call[1]).toBe("2020-01-01");
        // Clamped to today — never 2099. The mocked athlete has no stored
        // timezone, so their today is the UTC date.
        expect(call[2]).not.toBe("2099-12-31");
        expect(call[2]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        const today = new Date().toISOString().split("T")[0];
        expect(call[2]).toBe(today);
      });

      testInvalidDates(endpoint);

      it("should return 500 when storage throws an error", async () => {
        vi.mocked(storageMethod).mockRejectedValue(new Error("Database error"));

        const response = await request(app).get(endpoint);

        expect(response.status).toBe(500);
        expect(response.body).toHaveProperty("error");
      });
    });
  };

  // ⚡ Bolt Optimization: /exercise-analytics now shares the column-slim
  // getPersonalRecordSetsCoalesced cache with /personal-records (both routes'
  // calculators only read the same scalar fields) instead of the fat
  // getExerciseSetsCoalesced one, so its storage mock moves to match.
  testEndpoint("/api/v1/exercise-analytics", calculateExerciseAnalytics, { "Bench Press": { totalVolume: 1000, setsCount: 1, history: [] } }, storage.analytics.getExerciseSetsForPersonalRecords);

  describe("getPersonalRecordSetsCoalesced caching logic (exercised via /exercise-analytics)", () => {
    const makeRequest = () => request(app).get("/api/v1/exercise-analytics");

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("should coalesce concurrent requests to the database", async () => {
      type ExerciseSetWithDate = Awaited<ReturnType<typeof storage.analytics.getExerciseSetsForPersonalRecords>>;
      let resolvePromise: (value: ExerciseSetWithDate) => void;
      const delayedPromise = new Promise<ExerciseSetWithDate>((resolve) => {
        resolvePromise = resolve;
      });

      vi.mocked(storage.analytics.getExerciseSetsForPersonalRecords).mockImplementation(() => delayedPromise);

      const p1 = makeRequest();
      const p2 = makeRequest();
      const p3 = makeRequest();

      // Advance timers to trigger the timeout resolution if needed,
      // but here we just manually resolve the promise right away since we are coalescing
      resolvePromise([
        { id: "set1", exerciseName: "Squat", weight: "100", reps: 10 }
      ]);

      // Allow the event loop to tick so the promises can resolve
      vi.advanceTimersByTime(50);

      const [res1, res2, res3] = await Promise.all([p1, p2, p3]);

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      expect(res3.status).toBe(200);

      expect(storage.analytics.getExerciseSetsForPersonalRecords).toHaveBeenCalledTimes(1);
    });

    it("should coalesce sequential requests within the 5-minute TTL", async () => {
      vi.mocked(storage.analytics.getExerciseSetsForPersonalRecords).mockResolvedValue([]);

      await makeRequest();
      await makeRequest();

      expect(storage.analytics.getExerciseSetsForPersonalRecords).toHaveBeenCalledTimes(1);
    });

    it("should refetch from DB after the 5-minute TTL expires", async () => {
      vi.mocked(storage.analytics.getExerciseSetsForPersonalRecords).mockResolvedValue([]);

      await makeRequest();

      // Advance time by 5 minutes + 1 second
      vi.advanceTimersByTime((5 * 60 * 1000) + 1000);

      await makeRequest();

      expect(storage.analytics.getExerciseSetsForPersonalRecords).toHaveBeenCalledTimes(2);
    });

    it("should clear cache if the promise rejects so subsequent requests retry immediately", async () => {
      vi.mocked(storage.analytics.getExerciseSetsForPersonalRecords)
        .mockRejectedValueOnce(new Error("Database error"))
        .mockResolvedValueOnce([]);

      const res1 = await makeRequest();
      const res2 = await makeRequest();

      expect(res1.status).toBe(500);
      expect(res2.status).toBe(200);

      // Even without advancing time, the cache should clear on failure
      expect(storage.analytics.getExerciseSetsForPersonalRecords).toHaveBeenCalledTimes(2);
    });
  });

  describe("GET /api/v1/training-overview", () => {
    const zeroStats = {
      totalWorkouts: 0,
      avgPerWeek: 0,
      totalDuration: 0,
      avgDuration: 0,
      avgRpe: null,
      avgCompliancePct: null,
    } as const;
    const emptyTrainingLoad = {
      currentUtss: 0,
      acuteAvg: 0,
      chronicAvg: 0,
      acwr: null,
      zone: "insufficient_data" as const,
      tsb: null,
      monotony: null,
      strain: null,
      monotonyZone: "ok" as const,
      hrTss: null,
      hrZone: null,
      tss: null,
      hrZones: [],
      estimatedLthr: 0,
      powerTssEstimated: true,
      flaggedVectors: [],
      activeRestrictions: [],
      downshiftRationale: null,
      trend: [],
    };
    const makeTrainingOverview = (
      overrides: Partial<ReturnType<typeof calculateTrainingOverview>> = {},
    ): ReturnType<typeof calculateTrainingOverview> => ({
      weeklySummaries: [],
      workoutDates: [],
      categoryTotals: {},
      stationCoverage: [],
      movementPatternCoverage: [],
      muscleGroupCoverage: [],
      currentStreak: 0,
      weeklyCompletedWorkouts: 0,
      weeklyGoal: 5,
      currentStats: zeroStats,
      trainingLoad: emptyTrainingLoad,
      ...overrides,
    });

    it("should return training overview data", async () => {
      const mockOverview = makeTrainingOverview({
        weeklySummaries: [{ weekStart: "2026-01-12", workoutCount: 3 }],
        workoutDates: ["2026-01-13"],
        currentStats: { ...zeroStats, totalWorkouts: 3, avgPerWeek: 3 },
      });

      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getAllExerciseSetsWithDates).mockResolvedValue([]);
      vi.mocked(calculateTrainingOverview).mockReturnValue(mockOverview);

      const response = await request(app).get("/api/v1/training-overview");

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockOverview);
      // No `from` query param → no previous-window fetch.
      expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith("test_user_id", undefined, undefined, {
        onlyTraining: true,
      });
      expect(storage.analytics.getAllExerciseSetsWithDates).toHaveBeenCalledWith("test_user_id", undefined, undefined, {
        onlyTraining: true,
      });
      expect(storage.analytics.getExerciseLoadTags).toHaveBeenCalled();
      expect(storage.users.getUser).toHaveBeenCalledWith("test_user_id");
      expect(calculateTrainingOverview).toHaveBeenCalled();
    });


    it("treats exercise_sets as authoritative for mixed records (legacy text + sets)", async () => {
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
        { id: "log-1", userId: "test_user_id", date: "2026-02-01", mainWorkout: "Legacy: row 3x500m" },
      ]);
      vi.mocked(storage.analytics.getAllExerciseSetsWithDates).mockResolvedValue([
        { id: "set-1", workoutLogId: "log-1", exerciseName: "SkiErg", reps: null, distance: "1000", date: "2026-02-01" },
      ]);
      vi.mocked(calculateTrainingOverview).mockReturnValue(makeTrainingOverview({
        workoutDates: ["2026-02-01"],
      }));

      const response = await request(app).get("/api/v1/training-overview");
      expect(response.status).toBe(200);
      expect(calculateTrainingOverview).toHaveBeenCalledWith(
        expect.any(Array),
        expect.arrayContaining([expect.objectContaining({ exerciseName: "SkiErg" })]),
        undefined,
        expect.objectContaining({
          weeklyGoal: 5,
          loadTags: [],
          trainingLoadInput: expect.objectContaining({
            workoutLogs: expect.any(Array),
            exerciseSets: expect.any(Array),
            currentDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          }),
          weightUnit: "kg",
          athlete: { age: null, gender: null, restingHr: null, bodyweightKg: null, maxHr: null, ftp: null },
        }),
      );
    });
    it("should pass date params to storage", async () => {
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getAllExerciseSetsWithDates).mockResolvedValue([]);
      vi.mocked(calculateTrainingOverview).mockReturnValue(makeTrainingOverview());

      const response = await request(app).get("/api/v1/training-overview?from=2026-01-01&to=2026-03-31");

      expect(response.status).toBe(200);
      expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith("test_user_id", "2026-01-01", "2026-03-31", {
        onlyTraining: true,
      });
    });

    it("fetches a same-length previous window when `from` is set", async () => {
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getAllExerciseSetsWithDates).mockResolvedValue([]);
      vi.mocked(calculateTrainingOverview).mockReturnValue(makeTrainingOverview({
        previousStats: zeroStats,
      }));

      await request(app).get("/api/v1/training-overview?from=2026-02-01&to=2026-02-28");

      // Current window: 2026-02-01 → 2026-02-28 (28 days). The 70-day
      // training-load window (2025-12-20 → 2026-02-28) starts earlier and
      // shares the same end date, so it's fetched once and the current window
      // is derived from it in memory rather than fetched separately (see
      // assembleTrainingOverview) — no call for the narrower "2026-02-01"
      // range appears here.
      // Previous window must end one day before 2026-02-01 and be 28 days long.
      // That gives 2026-01-04 → 2026-01-31.
      const calls = vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mock.calls;
      const TRAINING_ONLY = { onlyTraining: true };
      expect(calls).toContainEqual(["test_user_id", "2025-12-20", "2026-02-28", TRAINING_ONLY]);
      expect(calls).toContainEqual(["test_user_id", "2026-01-04", "2026-01-31", TRAINING_ONLY]);
      // calculateTrainingOverview is invoked with the previous logs as the 3rd arg.
      expect(vi.mocked(calculateTrainingOverview).mock.calls[0][2]).toEqual([]);
    });

    it("skips the previous-window fetch when `from` is absent", async () => {
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getAllExerciseSetsWithDates).mockResolvedValue([]);
      vi.mocked(calculateTrainingOverview).mockReturnValue(makeTrainingOverview());

      await request(app).get("/api/v1/training-overview");

      // The current (all-time) window and the 70-day load window share the
      // same upper bound (today) and the current window is unbounded below,
      // so it's always the wider range — one fetch covers both, and the load
      // window is derived from it in memory. No previous-window fetch either.
      expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledTimes(1);
      // calculateTrainingOverview invoked with `undefined` for the previous logs arg.
      expect(vi.mocked(calculateTrainingOverview).mock.calls[0][2]).toBeUndefined();
    });

    it("passes the user's weekly goal into the overview calculator", async () => {
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getAllExerciseSetsWithDates).mockResolvedValue([]);
      vi.mocked(storage.users.getUser).mockResolvedValue({ weeklyGoal: 7 });
      vi.mocked(calculateTrainingOverview).mockReturnValue(makeTrainingOverview({
        weeklyGoal: 7,
      }));

      await request(app).get("/api/v1/training-overview");

      expect(calculateTrainingOverview).toHaveBeenCalledWith(
        [],
        [],
        undefined,
        expect.objectContaining({
          weeklyGoal: 7,
          loadTags: [],
          trainingLoadInput: expect.objectContaining({
            workoutLogs: [],
            exerciseSets: [],
            currentDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          }),
          weightUnit: "kg",
          athlete: { age: null, gender: null, restingHr: null, bodyweightKg: null, maxHr: null, ftp: null },
        }),
      );
    });

    it("passes the user's weight unit into the overview calculator", async () => {
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getAllExerciseSetsWithDates).mockResolvedValue([]);
      vi.mocked(storage.users.getUser).mockResolvedValue({ weeklyGoal: 5, weightUnit: "lbs" });
      vi.mocked(calculateTrainingOverview).mockReturnValue(makeTrainingOverview());

      await request(app).get("/api/v1/training-overview");

      // weightUnit is nested in the options object (4th arg) to calculateTrainingOverview.
      expect(vi.mocked(calculateTrainingOverview).mock.calls[0][3]?.weightUnit).toBe("lbs");
    });

    testInvalidDates("/api/v1/training-overview");
  });

  describe("GET /api/v1/analytics/internal/structured-exercise-health", () => {
    it("returns 401 when the internal analytics secret is not configured", async () => {
      env.INTERNAL_ANALYTICS_SECRET = undefined;

      const response = await request(app)
        .get("/api/v1/analytics/internal/structured-exercise-health")
        .set("x-internal-analytics-secret", "internal-secret");

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized", code: "UNAUTHORIZED" });
      expect(db.execute).not.toHaveBeenCalled();
    });

    it("returns 401 when the internal analytics secret is missing or wrong", async () => {
      const missing = await request(app).get("/api/v1/analytics/internal/structured-exercise-health");
      const wrong = await request(app)
        .get("/api/v1/analytics/internal/structured-exercise-health")
        .set("x-internal-analytics-secret", "wrong-secret");

      expect(missing.status).toBe(401);
      expect(wrong.status).toBe(401);
      expect(db.execute).not.toHaveBeenCalled();
    });

    it("returns structured exercise health data when the secret matches", async () => {
      vi.mocked(db.execute)
        .mockResolvedValueOnce({ rows: [{ day: "2026-05-16", total_rows: 10, structured_rows: 8, legacy_only_rows: 2, failed_hydration_backlog: 1, legacy_only_pct: 20 }] })
        .mockResolvedValueOnce({ rows: [{ day: "2026-05-16", owner_type: "workout", source: "manual", counter_name: "parse_text_succeeded", value: 3 }] });

      const response = await request(app)
        .get("/api/v1/analytics/internal/structured-exercise-health")
        .set("x-internal-analytics-secret", "internal-secret");

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        rollups: [{ day: "2026-05-16", total_rows: 10, structured_rows: 8, legacy_only_rows: 2, failed_hydration_backlog: 1, legacy_only_pct: 20 }],
        counters: [{ day: "2026-05-16", owner_type: "workout", source: "manual", counter_name: "parse_text_succeeded", value: 3 }],
      });
      expect(db.execute).toHaveBeenCalledTimes(2);
    });
  });

  describe("GET /api/v1/weekly-review", () => {
    beforeEach(() => {
      vi.mocked(storage.users.getUser).mockResolvedValue({ weeklyGoal: 4, userTimezone: "UTC" });
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getPlanDaysByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getExerciseSetsForPersonalRecords).mockResolvedValue([]);
      vi.mocked(storage.timelineAnnotations.list).mockResolvedValue([]);
      vi.mocked(storage.weeklyReviews.getIntents).mockResolvedValue(new Map());
      vi.mocked(calculatePersonalRecords).mockReturnValue({});
    });

    it("returns the requested week, anchored to its Monday", async () => {
      // A Thursday resolves to the week that contains it rather than 400-ing.
      const response = await request(app).get("/api/v1/weekly-review?week=2026-06-18");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        weekStart: "2026-06-15",
        weekEnd: "2026-06-21",
        timezone: "UTC",
        weeklyGoal: 4,
        hasPlan: false,
      });
    });

    it("defaults to the most recently completed week", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-06-17T12:00:00Z"));
      try {
        const response = await request(app).get("/api/v1/weekly-review");

        expect(response.status).toBe(200);
        expect(response.body.weekStart).toBe("2026-06-08");
        expect(response.body.isCurrentWeek).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("splits sessions logged from plan completions", async () => {
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
        { id: "wl-1", date: "2026-06-16", focus: "Run", duration: 45, rpe: 6, source: "strava", planDayId: null },
      ]);
      vi.mocked(storage.analytics.getPlanDaysByDateRange).mockResolvedValue([
        { id: "pd-1", date: "2026-06-16", focus: "Run", mainWorkout: "5 km easy", status: "missed", skipReason: null, planName: "Plan" },
      ]);

      const response = await request(app).get("/api/v1/weekly-review?week=2026-06-15");

      expect(response.status).toBe(200);
      expect(response.body.current).toMatchObject({ sessionsLogged: 1, sessionsPlanned: 1, plannedCompleted: 0, missed: 1 });
      expect(response.body.plannedDays).toHaveLength(1);
    });

    it("rejects a malformed or impossible week param", async () => {
      for (const week of ["not-a-date", "2026-6-1", "2026-02-31"]) {
        const response = await request(app).get(`/api/v1/weekly-review?week=${week}`);
        expect(response.status).toBe(400);
        expect(response.body.code).toBe("BAD_REQUEST");
      }
      expect(storage.analytics.getWorkoutLogsByDateRange).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/v1/weekly-review/intent", () => {
    beforeEach(() => {
      vi.mocked(storage.weeklyReviews.setIntent).mockImplementation((_userId, weekStart, intent) =>
        Promise.resolve({ id: "wr-1", userId: "test_user_id", weekStart, intent, createdAt: new Date(), updatedAt: new Date() }),
      );
    });

    it("anchors the week to its Monday before writing", async () => {
      // The unique index is on (user_id, week_start): a mid-week date taken at
      // face value would open a second row for a week that must hold one.
      const response = await request(app)
        .post("/api/v1/weekly-review/intent")
        .send({ week: "2026-06-18", intent: "three runs" });

      expect(response.status).toBe(200);
      expect(storage.weeklyReviews.setIntent).toHaveBeenCalledWith("test_user_id", "2026-06-15", "three runs");
    });

    it("stores a blank intent as null so the week reads as unset", async () => {
      const response = await request(app)
        .post("/api/v1/weekly-review/intent")
        .send({ week: "2026-06-15", intent: "   " });

      expect(response.status).toBe(200);
      expect(storage.weeklyReviews.setIntent).toHaveBeenCalledWith("test_user_id", "2026-06-15", null);
    });

    it("trims surrounding whitespace", async () => {
      await request(app)
        .post("/api/v1/weekly-review/intent")
        .send({ week: "2026-06-15", intent: "  three runs  " });

      expect(storage.weeklyReviews.setIntent).toHaveBeenCalledWith("test_user_id", "2026-06-15", "three runs");
    });

    it("rejects a malformed week and an over-long intent", async () => {
      const badWeek = await request(app).post("/api/v1/weekly-review/intent").send({ week: "nope", intent: "x" });
      expect(badWeek.status).toBe(400);

      const tooLong = await request(app)
        .post("/api/v1/weekly-review/intent")
        .send({ week: "2026-06-15", intent: "x".repeat(281) });
      expect(tooLong.status).toBe(400);

      expect(storage.weeklyReviews.setIntent).not.toHaveBeenCalled();
    });

    // Tech debt #43: shape-only validation took an impossible day, which
    // rolled forward into the next month and wrote the intent to that week.
    it("rejects a well-formed but impossible week, as the review's GET does", async () => {
      const impossible = await request(app)
        .post("/api/v1/weekly-review/intent")
        .send({ week: "2026-02-31", intent: "three runs" });

      expect(impossible.status).toBe(400);
      expect(impossible.body.code).toBe("VALIDATION_ERROR");
      expect(storage.weeklyReviews.setIntent).not.toHaveBeenCalled();
    });
  });
});

// C4 (CODEBASE_ANALYSIS_2026-10-03): `to` was clamped to the server's UTC date.
describe("GET /api/v1/personal-records", () => {
  let app: express.Express;

  beforeEach(async () => {
    await resetRouteTestState();
    vi.resetAllMocks();
    _prCacheForTesting.clear();
    app = createTestApp(analyticsRouter);
  });

  const loggedSet = (exerciseName: string, weight: number, date: string) => ({
    exerciseName,
    customLabel: null,
    category: "strength",
    weight,
    reps: null,
    distance: null,
    time: null,
    weightUnit: "kg",
    distanceUnit: "m",
    workoutLogId: `log-${date}`,
    date,
  });
  const history = [
    loggedSet("back_squat", 120, "2026-06-10"),
    loggedSet("back_squat", 140, "2026-01-12"),
    loggedSet("deadlift", 180, "2026-01-12"),
  ];
  const record = (value: number, date: string) => ({ value, date, workoutLogId: `log-${date}` });

  it("lists the exercises trained in the dates, with their all-time records", async () => {
    vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mockResolvedValue(history);

    const response = await request(app).get(
      "/api/v1/personal-records?from=2026-04-01&to=2026-06-30",
    );

    expect(response.status).toBe(200);
    // The 120 kg squat of June is not a record: 140 kg was lifted in January.
    expect(response.body).toEqual({
      back_squat: {
        category: "strength",
        customLabel: null,
        maxWeight: record(140, "2026-01-12"),
      },
    });
    // The whole history, so the cache entry is the undated request's.
    expect(
      vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mock.calls,
    ).toContainEqual(["test_user_id", undefined, undefined, { onlyTraining: true }]);
  });

  it("gives the records as they stood at the end of the dates", async () => {
    vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mockResolvedValue([
      loggedSet("back_squat", 150, "2026-07-20"),
      ...history,
    ]);

    const response = await request(app).get("/api/v1/personal-records?to=2026-06-30");

    expect(response.body.back_squat.maxWeight).toEqual(record(140, "2026-01-12"));
    expect(response.body.deadlift.maxWeight).toEqual(record(180, "2026-01-12"));
  });

  it("reads every set in the athlete's current unit", async () => {
    vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mockResolvedValue(history);
    // Read per request so a unit switch shows on the next call instead of
    // after the sets cache's TTL (audit L4).
    vi.mocked(storage.users).getUser.mockResolvedValue({
      id: "test_user_id",
      weightUnit: "lbs",
      distanceUnit: "miles",
    } as never);

    const response = await request(app).get("/api/v1/personal-records");

    expect(response.body.back_squat.maxWeight.value).toBeCloseTo(308.6, 0);
  });

  it.each(["from", "to"])("should return 400 for an invalid %s date", async (param) => {
    const response = await request(app).get(`/api/v1/personal-records?${param}=invalid-date`);

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: `Invalid '${param}' date format`,
      code: "BAD_REQUEST",
    });
  });

  it("should return 500 when storage throws an error", async () => {
    vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mockRejectedValue(
      new Error("Database error"),
    );

    const response = await request(app).get("/api/v1/personal-records");

    expect(response.status).toBe(500);
    expect(response.body).toHaveProperty("error");
  });
});

// The client sends the athlete's local today, so east of UTC every local
// morning lost today's sessions from PRs, progression and the overview.
describe("Analytics date clamp uses the athlete's today, not the UTC date (C4)", () => {
  let app: express.Express;

  beforeEach(async () => {
    await resetRouteTestState();
    vi.resetAllMocks();
    _cacheForTesting.clear();
    _prCacheForTesting.clear();
    _workoutLogCacheForTesting.clear();
    // 22:00 UTC on the 2nd is already 08:00 on the 3rd in Sydney.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T22:00:00Z"));
    vi.mocked(storage.users.getUser).mockResolvedValue({ weeklyGoal: 5, userTimezone: "Australia/Sydney" } as never);
    app = createTestApp(analyticsRouter);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["2026-10-03", "2099-12-31"])(
    "/personal-records reads up to the athlete's today, asked for %s",
    async (to) => {
      const set = (weight: number, date: string) =>
        ({ exerciseName: "back_squat", category: "strength", weight, workoutLogId: date, date }) as never;
      vi.mocked(storage.analytics).getExerciseSetsForPersonalRecords.mockResolvedValue([
        set(200, "2026-10-04"),
        set(120, "2026-10-03"),
        set(110, "2026-10-02"),
      ]);

      const response = await request(app).get(`/api/v1/personal-records?from=2026-09-04&to=${to}`);

      expect(response.status).toBe(200);
      expect(response.body.back_squat.maxWeight).toMatchObject({ value: 120, date: "2026-10-03" });
    },
  );

  it("/exercise-analytics keeps a local-today 'to' that is ahead of UTC", async () => {
    const response = await request(app).get("/api/v1/exercise-analytics?from=2026-09-04&to=2026-10-03");

    expect(response.status).toBe(200);
    // Clamped to the UTC date this was 2026-10-02: this morning's session vanished.
    expect(storage.analytics.getExerciseSetsForPersonalRecords).toHaveBeenCalledWith(
      "test_user_id", "2026-09-04", "2026-10-03", { onlyTraining: true },
    );
  });

  it("/exercise-analytics still clamps a future 'to', to the athlete's today", async () => {
    const response = await request(app).get("/api/v1/exercise-analytics?from=2026-09-04&to=2099-12-31");

    expect(response.status).toBe(200);
    expect(storage.analytics.getExerciseSetsForPersonalRecords).toHaveBeenCalledWith(
      "test_user_id", "2026-09-04", "2026-10-03", { onlyTraining: true },
    );
  });

  it("ends the training overview's window, and its load model's today, on the athlete's today", async () => {
    const response = await request(app).get("/api/v1/training-overview?from=2026-07-06&to=2026-10-03");

    expect(response.status).toBe(200);
    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith(
      "test_user_id", "2026-07-06", "2026-10-03", { onlyTraining: true },
    );
    expect(vi.mocked(calculateTrainingOverview).mock.calls[0][3]?.trainingLoadInput?.currentDate).toBe("2026-10-03");
  });

  // D7 (REFACTORING_REVIEW 2026-09-23): "All time" sends no dates, and the load
  // model's today fell back to the UTC date, a day behind in Sydney here.
  it("anchors an 'All time' overview's load model on the athlete's today", async () => {
    const response = await request(app).get("/api/v1/training-overview");

    expect(response.status).toBe(200);
    expect(vi.mocked(calculateTrainingOverview).mock.calls[0][3]?.trainingLoadInput?.currentDate).toBe("2026-10-03");
  });

  it("measures the previous window back from the athlete's today when only 'from' is sent", async () => {
    const response = await request(app).get("/api/v1/training-overview?from=2026-09-04");

    expect(response.status).toBe(200);
    // 2026-09-04..2026-10-03 is 30 days, so the previous window is the 30 before it.
    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith(
      "test_user_id", "2026-08-05", "2026-09-03", { onlyTraining: true },
    );
  });
});
