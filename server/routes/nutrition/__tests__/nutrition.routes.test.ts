import { addDaysToISODate, toIsoDateUtc } from "@shared/dateUtils";
import { OAT_BAR_LABEL_SCAN } from "@shared/nutritionTestFixtures";
import { NUTRITION_RANGE_MAX_DAYS } from "@shared/schema";
import express, { Router } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { env } from "../../../env";
import { AppError, ErrorCode } from "../../../errors";
import { clearRateLimitBuckets } from "../../../routeUtils";
import { getNutritionAnchor, regenerateAndStoreNutritionInsights } from "../../../services/analyticsPersistence";
import { lookupBarcode } from "../../../services/nutrition/barcode";
import { getFoodWithServings } from "../../../services/nutrition/foodDetail";
import { searchFoods } from "../../../services/nutrition/foodSearch";
import { makeLogRow } from "../../../services/nutrition/foodTestFixture";
import { parseNutritionLabel } from "../../../services/nutrition/labelParser";
import { parseMealFromPhoto, parseMealFromText, resolveAndPreview } from "../../../services/nutrition/mealParser";
import { storage } from "../../../storage";
import { createTestApp } from "../../__tests__/testUtils";
import nutritionIndexRouter from "../index";
import { registerNutritionRoutes } from "../nutrition.routes";

vi.mock("../../../clerkAuth", () => ({
  isAuthenticated: (req: Record<string, unknown>, _res: unknown, next: () => void) => {
    req.auth = { userId: "test_user" };
    next();
  },
}));

vi.mock("../../../types", () => ({ getUserId: () => "test_user" }));

vi.mock("../../../services/nutrition/foodSearch", () => ({ searchFoods: vi.fn() }));
vi.mock("../../../services/nutrition/foodDetail", () => ({ getFoodWithServings: vi.fn() }));
vi.mock("../../../services/nutrition/barcode", () => ({ lookupBarcode: vi.fn() }));
vi.mock("../../../services/nutrition/mealParser", () => ({
  parseMealFromText: vi.fn(),
  parseMealFromPhoto: vi.fn(),
  resolveAndPreview: vi.fn(),
}));
vi.mock("../../../services/nutrition/labelParser", () => ({ parseNutritionLabel: vi.fn() }));
// AI consent/budget gates are exercised in ai.test.ts; here they pass through so
// the Phase 4 parse route's own logic is what's under test.
vi.mock("../../../middleware/aiConsent", () => ({
  aiConsentCheck: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/aibudget", () => ({
  aiBudgetCheck: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("../../../storage", () => ({
  storage: {
    users: { getUser: vi.fn() },
    workouts: {
      getWorkoutLog: vi.fn(),
      getExerciseSetsByPlanDays: vi.fn(),
      getWorkoutStructuresByPlanDays: vi.fn(),
    },
    analytics: {
      getRunPaceSamples: vi.fn(),
      getWorkoutLogsByDateRange: vi.fn(),
      getPlannedDaysForDate: vi.fn(),
      getTrainingLoadSets: vi.fn(),
      getExerciseLoadTags: vi.fn(),
    },
    analyticsResults: { get: vi.fn() },
    timeline: { getUpcomingPlannedDays: vi.fn() },
    nutrition: {
      getVisibleFoodById: vi.fn(),
      getRecentFoods: vi.fn(),
      listCustomFoods: vi.fn(),
      createCustomFood: vi.fn(),
      updateCustomFood: vi.fn(),
      deleteCustomFood: vi.fn(),
      createServing: vi.fn(),
      deleteServing: vi.fn(),
      listFavorites: vi.fn(),
      addFavorite: vi.fn(),
      removeFavorite: vi.fn(),
      createLogEntry: vi.fn(),
      createLogEntriesBatch: vi.fn(),
      getVisibleFoodsByIds: vi.fn(),
      listEntriesWithFoodForDate: vi.fn(),
      listEntriesWithFoodInWindow: vi.fn(),
      listEntriesWithFoodForDateRange: vi.fn(),
      updateLogEntry: vi.fn(),
      deleteLogEntry: vi.fn(),
      repeatDay: vi.fn(),
      createRecipe: vi.fn(),
      updateRecipe: vi.fn(),
      deleteRecipe: vi.fn(),
      listRecipes: vi.fn(),
      getRecipeWithIngredients: vi.fn(),
      getCurrentTarget: vi.fn(),
      listTargets: vi.fn(),
      createTarget: vi.fn(),
      getMealTargetOverrides: vi.fn(),
      upsertMealTarget: vi.fn(),
      deleteMealTarget: vi.fn(),
      getLatestLogDate: vi.fn(),
    },
  },
}));

vi.mock("../../../services/analyticsPersistence", () => ({
  getNutritionAnchor: vi.fn(async () => ({ latestDate: null, entryCount: 0 })),
  regenerateAndStoreNutritionInsights: vi.fn(),
}));

function buildApp(): express.Express {
  const router = Router();
  registerNutritionRoutes(router);
  return createTestApp(router);
}

describe("nutrition routes", () => {
  let app: express.Express;

  beforeEach(() => {
    // resetAllMocks (not clearAllMocks) so a mockResolvedValue set by one test
    // can't leak into the next under a shuffled execution order; the defaults
    // every test relies on are re-established just below.
    vi.resetAllMocks();
    clearRateLimitBuckets();
    app = buildApp();
    // Chicago is UTC-5 in June, so an 02:30Z instant is the previous local day.
    vi.mocked(storage.users.getUser).mockResolvedValue({ userTimezone: "America/Chicago" });
    // Default to a rest day for the per-meal fuelling lookups; tests that exercise
    // a workout override these.
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
    vi.mocked(storage.analytics.getPlannedDaysForDate).mockResolvedValue([]);
    // Per-meal overrides default to none; the override-merge tests set their own.
    vi.mocked(storage.nutrition.getMealTargetOverrides).mockResolvedValue(new Map());
  });

  // GET the summary for the fixture date, asserting the 200 every summary
  // test expects, and hand back the response for body assertions.
  async function getSummary() {
    const res = await request(app).get("/api/v1/nutrition/summary?date=2026-06-07");
    expect(res.status).toBe(200);
    return res;
  }

  describe("POST /logs", () => {
    it("computes logDate server-side from the user's timezone", async () => {
      vi.mocked(storage.nutrition.getVisibleFoodById).mockResolvedValue({ id: "food1" });
      vi.mocked(storage.nutrition.createLogEntry).mockResolvedValue({ id: "entry1" });

      const res = await request(app).post("/api/v1/nutrition/logs").send({
        foodId: "food1",
        quantityG: 150,
        mealType: "lunch",
        loggedAt: "2026-06-07T02:30:00Z",
      });

      expect(res.status).toBe(201);
      expect(storage.nutrition.createLogEntry).toHaveBeenCalledWith(
        "test_user",
        expect.objectContaining({ foodId: "food1", quantityG: 150, mealType: "lunch", logDate: "2026-06-06" }),
      );
    });

    it("records entryMethod from the request (barcode)", async () => {
      vi.mocked(storage.nutrition.getVisibleFoodById).mockResolvedValue({ id: "food1" });
      vi.mocked(storage.nutrition.createLogEntry).mockResolvedValue({ id: "entry1" });
      await request(app).post("/api/v1/nutrition/logs").send({
        foodId: "food1",
        quantityG: 100,
        mealType: "snack",
        loggedAt: "2026-06-07T12:00:00Z",
        entryMethod: "barcode",
      });
      expect(storage.nutrition.createLogEntry).toHaveBeenCalledWith(
        "test_user",
        expect.objectContaining({ entryMethod: "barcode" }),
      );
    });

    it("404s when the food is not visible to the user", async () => {
      vi.mocked(storage.nutrition.getVisibleFoodById).mockResolvedValue(undefined);
      const res = await request(app).post("/api/v1/nutrition/logs").send({
        foodId: "missing",
        quantityG: 100,
        mealType: "snack",
        loggedAt: "2026-06-07T12:00:00Z",
      });
      expect(res.status).toBe(404);
      expect(storage.nutrition.createLogEntry).not.toHaveBeenCalled();
    });

    it("400s on invalid input", async () => {
      const res = await request(app)
        .post("/api/v1/nutrition/logs")
        .send({ quantityG: -5, mealType: "lunch", loggedAt: "2026-06-07T12:00:00Z" });
      expect(res.status).toBe(400);
      expect(storage.nutrition.createLogEntry).not.toHaveBeenCalled();
    });
  });

  describe("GET /summary", () => {
    // 100 g of a Banana logged at breakfast — 89 kcal / 1.1 g protein per 100 g.
    const row = makeLogRow(
      { userId: "test_user" },
      {
        name: "Banana",
        caloriesPer100g: 89,
        proteinPer100g: 1.1,
        carbPer100g: 23,
        fatPer100g: 0.3,
        fiberPer100g: 2.6,
      },
    );

    it("returns totals + per-meal entries for a date", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([row]);
      const res = await getSummary();
      expect(res.body.totals.calories).toBe(89);
      expect(res.body.meals.breakfast).toHaveLength(1);
    });

    it("400s on an invalid date", async () => {
      const res = await request(app).get("/api/v1/nutrition/summary?date=not-a-date");
      expect(res.status).toBe(400);
    });

    it("returns a null effectiveTarget when the user has no target", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([row]);
      const res = await getSummary();
      expect(res.body.effectiveTarget).toBeNull();
      // No target ⇒ no per-meal targets either.
      expect(res.body.mealTargets).toBeNull();
      // No BMR profile either → no energy block, and no training-data reads.
      expect(res.body.energy).toBeNull();
      expect(storage.analytics.getWorkoutLogsByDateRange).not.toHaveBeenCalled();
    });

    it("includes the day's energy balance when the profile supports a BMR", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([row]);
      vi.mocked(storage.users.getUser).mockResolvedValue({
        userTimezone: "America/Chicago",
        bodyweightKg: 75,
        heightCm: 180,
        age: 30,
        gender: "male",
        activityLevel: "moderate",
      });
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
        { calories: 600 },
      ] as never);

      const res = await getSummary();
      // BMR 1730 × 1.2 + 600 measured = 2676 out vs 89 kcal logged.
      expect(res.body.energy).toMatchObject({ basis: "measured", outKcal: 2676, inKcal: 89 });
      // The energy block reuses the handler's user row rather than reading it again.
      expect(vi.mocked(storage.users).getUser.mock.calls).toHaveLength(1);
    });

    it("reads the day's workout logs once when both the energy balance and per-meal targets need them", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([row]);
      vi.mocked(storage.users.getUser).mockResolvedValue({
        userTimezone: "America/Chicago",
        bodyweightKg: 75,
        heightCm: 180,
        age: 30,
        gender: "male",
        activityLevel: "moderate",
      });
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue({
        id: "t1", userId: "test_user", calories: 2000, proteinG: 150, carbG: 200, fatG: 60,
        periodizationEnabled: false, referenceUtss: null, carbGramsPerUtss: null, effectiveFrom: "2026-06-01",
      });
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
        { calories: 600, duration: 60, rpe: 7, startedAt: null, timeOfDayMin: 420 },
      ] as never);

      const res = await getSummary();
      expect(res.body.energy).toMatchObject({ basis: "measured", outKcal: 2676 });
      expect(res.body.mealTargets).not.toBeNull();
      // Both consumers read the same single-day query; it must run only once.
      expect(vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mock.calls).toHaveLength(1);
      // The logged workout wins over the plan, so the plan lookup is skipped.
      expect(vi.mocked(storage.analytics).getPlannedDaysForDate.mock.calls).toHaveLength(0);
    });

    it("reads the user row once when the date comes from the user's timezone", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([row]);
      const res = await request(app).get("/api/v1/nutrition/summary");
      expect(res.status).toBe(200);
      expect(vi.mocked(storage.users).getUser.mock.calls).toHaveLength(1);
    });

    it("returns a flat effective target (no periodisation) with per-meal targets", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([row]);
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue({
        id: "t1", userId: "test_user", calories: 2000, proteinG: 150, carbG: 200, fatG: 60,
        periodizationEnabled: false, referenceUtss: null, carbGramsPerUtss: null, effectiveFrom: "2026-06-01",
      });
      const res = await getSummary();
      expect(res.body.effectiveTarget).toMatchObject({ carbG: 200, carbDeltaG: 0, scaled: false });
      // Flat target ⇒ no UTSS/periodisation computation (no exercise-set read), but
      // per-meal targets still need the day's session, so the cheap lookup runs.
      expect(storage.analytics.getTrainingLoadSets).not.toHaveBeenCalled();
      expect(res.body.mealTargets).not.toBeNull();
    });

    it("scales a periodised target using the day's training load (1-day window)", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([row]);
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue({
        id: "t1", userId: "test_user", calories: 2000, proteinG: 150, carbG: 200, fatG: 60,
        periodizationEnabled: true, referenceUtss: 0, carbGramsPerUtss: 1, effectiveFrom: "2026-06-01",
      });
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getTrainingLoadSets).mockResolvedValue([]);
      vi.mocked(storage.analytics.getExerciseLoadTags).mockResolvedValue([]);
      vi.mocked(storage.timeline).getUpcomingPlannedDays.mockResolvedValue([]);
      const res = await getSummary();
      // No logged workouts ⇒ UTSS 0; the scaling path still runs (scaled: true).
      expect(res.body.effectiveTarget).toMatchObject({ scaled: true, utss: 0, carbDeltaG: 0, carbG: 200 });
      expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith(
        "test_user",
        "2026-06-07",
        "2026-06-07",
      );
    });

    it("fuels the day for a session planned and not done yet, and says so", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([row]);
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue({
        id: "t1", userId: "test_user", calories: 2000, proteinG: 150, carbG: 200, fatG: 60,
        periodizationEnabled: true, referenceUtss: 50, carbGramsPerUtss: 2, effectiveFrom: "2026-06-01",
      });
      vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mockResolvedValue([]);
      vi.mocked(storage.analytics.getTrainingLoadSets).mockResolvedValue([]);
      vi.mocked(storage.analytics).getExerciseLoadTags.mockResolvedValue([]);
      vi.mocked(storage.timeline).getUpcomingPlannedDays.mockResolvedValue([
        { date: "2026-06-07", focus: "Intervals", mainWorkout: "6 x 800 m", expectedDurationMin: 60, expectedRpe: 8, structureBlocks: [], exerciseSets: [] },
      ] as never);

      const { effectiveTarget } = (await getSummary()).body;
      // (112.8 - 50) x 2 g. It was a rest day's 200 - 100 g until the log came in.
      expect(effectiveTarget).toMatchObject({ utss: 112.8, carbDeltaG: 125.6, carbG: 325.6 });
      expect(effectiveTarget.explanation).toContain("today's planned load (UTSS 112.8) +125.6g");
    });

    const FLAT_TARGET = {
      id: "t1", userId: "test_user", calories: 2600, proteinG: 180, carbG: 320, fatG: 80,
      periodizationEnabled: false, referenceUtss: null, carbGramsPerUtss: null, effectiveFrom: "2026-06-01",
    };

    it("builds per-meal fuel targets around a logged morning workout", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([]);
      vi.mocked(storage.users.getUser).mockResolvedValue({ userTimezone: "America/Chicago", bodyweightKg: 75 });
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue(FLAT_TARGET);
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
        { date: "2026-06-07", duration: 60, rpe: 6 },
      ] as never);

      const res = await getSummary();
      expect(res.body.mealTargets).not.toBeNull();
      expect(res.body.mealTargets.breakfast.role).toBe("post_workout_recovery");
      expect(res.body.mealTargets.pre_workout).toBeDefined();
      // The literal post_workout slot stays inactive under the AM assumption.
      expect(res.body.mealTargets.post_workout).toBeUndefined();
    });

    it("builds rest-day per-meal targets when nothing is scheduled or logged", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([]);
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue(FLAT_TARGET);
      const res = await getSummary();
      expect(res.body.mealTargets).not.toBeNull();
      expect(res.body.mealTargets.pre_workout).toBeUndefined();
      expect(res.body.mealTargets.breakfast.role).toBe("standard");
    });

    it("uses a planned (not-yet-logged) session for the day's fuel targets", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([]);
      vi.mocked(storage.users.getUser).mockResolvedValue({ userTimezone: "America/Chicago", bodyweightKg: 75 });
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue(FLAT_TARGET);
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getPlannedDaysForDate).mockResolvedValue([
        { focus: "Run", expectedDurationMin: 60, expectedRpe: 8 },
      ]);

      const res = await getSummary();
      expect(res.body.mealTargets.breakfast.role).toBe("post_workout_recovery");
      expect(res.body.mealTargets.pre_workout).toBeDefined();
      expect(storage.analytics.getPlannedDaysForDate).toHaveBeenCalledWith("test_user", "2026-06-07");
    });

    // Taken for an hour of moderate work, it asked for 30 g before and 53 g
    // after, where its Timeline card said nothing before and 16 g after.
    it("fuels a planned session for what its exercises say, as its Timeline card does", async () => {
      vi.mocked(storage.nutrition).listEntriesWithFoodForDate.mockResolvedValue([]);
      vi.mocked(storage.users).getUser.mockResolvedValue({
        userTimezone: "America/Chicago",
        bodyweightKg: 75,
      } as never);
      vi.mocked(storage.nutrition).getCurrentTarget.mockResolvedValue(FLAT_TARGET);
      vi.mocked(storage.analytics).getPlannedDaysForDate.mockResolvedValue([
        {
          planDayId: "d1",
          focus: "Easy run",
          expectedDurationMin: null,
          expectedRpe: null,
          plannedTimeOfDayMin: null,
        },
      ]);
      vi.mocked(storage.analytics).getRunPaceSamples.mockResolvedValue([]);
      const easyRun = { exerciseName: "easy_run", plannedTime: 25 };
      vi.mocked(storage.workouts).getExerciseSetsByPlanDays.mockResolvedValue(
        new Map([["d1", [easyRun]]]) as never,
      );
      vi.mocked(storage.workouts).getWorkoutStructuresByPlanDays.mockResolvedValue(new Map());

      const { mealTargets } = (await getSummary()).body;

      expect(mealTargets.pre_workout).toBeUndefined();
      expect(mealTargets.breakfast).toMatchObject({ role: "post_workout_recovery", carbG: 16 });
    });

    it("lets a main session with no length outrank a short cooldown", async () => {
      vi.mocked(storage.nutrition).listEntriesWithFoodForDate.mockResolvedValue([]);
      vi.mocked(storage.users).getUser.mockResolvedValue({
        userTimezone: "America/Chicago",
        bodyweightKg: 75,
      } as never);
      vi.mocked(storage.nutrition).getCurrentTarget.mockResolvedValue(FLAT_TARGET);
      vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mockResolvedValue([
        { date: "2026-06-07", duration: 10, rpe: 3, timeOfDayMin: 480 },
        { date: "2026-06-07", duration: null, rpe: 8, timeOfDayMin: 1110 },
      ] as never);

      const { mealTargets } = (await getSummary()).body;

      expect(mealTargets.dinner.role).toBe("post_workout_recovery");
      expect(mealTargets.breakfast.role).toBe("standard");
    });

    it("places recovery on lunch for a planned midday session", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([]);
      vi.mocked(storage.users.getUser).mockResolvedValue({ userTimezone: "America/Chicago", bodyweightKg: 75 });
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue(FLAT_TARGET);
      vi.mocked(storage.analytics.getPlannedDaysForDate).mockResolvedValue([
        { focus: "Run", expectedDurationMin: 60, expectedRpe: 6, plannedTimeOfDayMin: 720 }, // 12:00 local
      ]);

      const res = await getSummary();
      expect(res.body.mealTargets.lunch.role).toBe("post_workout_recovery");
      expect(res.body.mealTargets.pre_workout).toBeUndefined();
    });

    it("derives an evening timing from a device startedAt (dinner recovery)", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([]);
      vi.mocked(storage.users.getUser).mockResolvedValue({ userTimezone: "America/Chicago", bodyweightKg: 75 });
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue(FLAT_TARGET);
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
        // 23:30Z is 18:30 in Chicago (UTC-5 in June) → evening.
        { date: "2026-06-07", duration: 60, rpe: 6, startedAt: new Date("2026-06-07T23:30:00Z") },
      ] as never);

      const res = await getSummary();
      expect(res.body.mealTargets.dinner.role).toBe("post_workout_recovery");
      expect(res.body.mealTargets.pre_workout).toBeUndefined();
    });

    it("honours a 5-meal schedule (afternoon snack appears)", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([]);
      vi.mocked(storage.users.getUser).mockResolvedValue({ userTimezone: "America/Chicago", bodyweightKg: 75, mealSchedule: 5 });
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue(FLAT_TARGET);
      const res = await getSummary();
      expect(res.body.mealTargets.snack_pm).toBeDefined();
    });

    it("honours a 3-meal schedule (snack dropped; dinner is the flex meal)", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([]);
      vi.mocked(storage.users.getUser).mockResolvedValue({ userTimezone: "America/Chicago", bodyweightKg: 75, mealSchedule: 3 });
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue(FLAT_TARGET);
      const res = await getSummary();
      expect(res.body.mealTargets.snack).toBeUndefined();
      expect(res.body.mealTargets.dinner.role).toBe("flex_remainder");
    });

    it("merges a per-meal override over the computed target", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([]);
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue(FLAT_TARGET);
      vi.mocked(storage.nutrition.getMealTargetOverrides).mockResolvedValue(
        new Map([["dinner", { mealType: "dinner", calories: null, proteinG: null, carbG: 123, fatG: null }]]) as never,
      );
      const res = await getSummary();
      expect(res.body.mealTargets.dinner.carbG).toBe(123);
      expect(res.body.mealTargets.dinner.reasonCodes).toContain("user_override");
    });
  });

  describe("per-meal target overrides", () => {
    it("POST upserts an override (effectiveFrom defaults to local today)", async () => {
      vi.mocked(storage.nutrition.upsertMealTarget).mockResolvedValue({ id: "mt1" } as never);
      const res = await request(app)
        .post("/api/v1/nutrition/meal-targets")
        .send({ mealType: "dinner", carbG: 120 });
      expect(res.status).toBe(201);
      expect(storage.nutrition.upsertMealTarget).toHaveBeenCalledWith(
        "test_user",
        expect.objectContaining({ mealType: "dinner", carbG: 120, effectiveFrom: expect.any(String) }),
      );
    });

    it("POST rejects an override with no values set", async () => {
      const res = await request(app).post("/api/v1/nutrition/meal-targets").send({ mealType: "dinner" });
      expect(res.status).toBe(400);
    });

    it("DELETE clears a meal's override", async () => {
      vi.mocked(storage.nutrition.deleteMealTarget).mockResolvedValue(undefined);
      const res = await request(app).delete("/api/v1/nutrition/meal-targets/dinner");
      expect(res.status).toBe(200);
      expect(storage.nutrition.deleteMealTarget).toHaveBeenCalledWith("test_user", "dinner");
    });

    it("DELETE rejects an unknown meal type", async () => {
      const res = await request(app).delete("/api/v1/nutrition/meal-targets/brunch");
      expect(res.status).toBe(404);
    });
  });

  describe("search / recent / favorites", () => {
    it("passes the userId to searchFoods and surfaces apiDegraded", async () => {
      vi.mocked(searchFoods).mockResolvedValue({ results: [{ id: "f1" }], apiDegraded: true });
      const res = await request(app).get("/api/v1/nutrition/foods/search?q=banana");
      expect(res.status).toBe(200);
      expect(res.body.apiDegraded).toBe(true);
      expect(searchFoods).toHaveBeenCalledWith("banana", "test_user");
    });

    it("strips another author's owner id from search, recent, detail and favourites responses (P16)", async () => {
      const own = { id: "own", createdByUserId: "test_user" };
      const theirs = { id: "theirs", createdByUserId: "user_other" };
      const shared = { id: "usda", createdByUserId: null };
      vi.mocked(searchFoods).mockResolvedValue({ results: [own, theirs, shared], apiDegraded: false });
      const search = await request(app).get("/api/v1/nutrition/foods/search?q=banana");
      expect(search.body.results.map((f: { createdByUserId: string | null }) => f.createdByUserId)).toEqual([
        "test_user",
        null,
        null,
      ]);

      vi.mocked(storage.nutrition.getRecentFoods).mockResolvedValue([theirs, own]);
      const recent = await request(app).get("/api/v1/nutrition/foods/recent");
      expect(recent.body.map((f: { createdByUserId: string | null }) => f.createdByUserId)).toEqual([
        null,
        "test_user",
      ]);

      vi.mocked(getFoodWithServings).mockResolvedValue({ food: theirs, servings: [] });
      const detail = await request(app).get("/api/v1/nutrition/foods/theirs");
      expect(detail.body.food).toEqual({ id: "theirs", createdByUserId: null });

      // A favourite can be another athlete's public custom food too.
      vi.mocked(storage.nutrition.listFavorites).mockResolvedValue([
        { ...theirs, lastQuantityG: 140, lastMealType: "breakfast" },
        { ...own, lastQuantityG: null, lastMealType: null },
      ]);
      const favorites = await request(app).get("/api/v1/nutrition/favorites");
      expect(favorites.body.map((f: { createdByUserId: string | null }) => f.createdByUserId)).toEqual([
        null,
        "test_user",
      ]);
      expect(favorites.body[0]).toMatchObject({ id: "theirs", lastQuantityG: 140, lastMealType: "breakfast" });
    });

    it("adds a favorite only for a visible food", async () => {
      vi.mocked(storage.nutrition.getVisibleFoodById).mockResolvedValue({ id: "f1" });
      vi.mocked(storage.nutrition.addFavorite).mockResolvedValue({ id: "fav1" });
      expect((await request(app).post("/api/v1/nutrition/favorites").send({ foodId: "f1" })).status).toBe(201);

      vi.mocked(storage.nutrition.getVisibleFoodById).mockResolvedValue(undefined);
      expect((await request(app).post("/api/v1/nutrition/favorites").send({ foodId: "x" })).status).toBe(404);
    });

    it("lists favorites with the portion each was last logged in", async () => {
      vi.mocked(storage.nutrition.listFavorites).mockResolvedValue([
        { id: "f1", name: "Banana", lastQuantityG: 140, lastMealType: "breakfast" },
      ]);

      const res = await request(app).get("/api/v1/nutrition/favorites");

      expect(res.status).toBe(200);
      // The portion is what lets a favourite chip log in one tap.
      expect(res.body[0]).toMatchObject({ lastQuantityG: 140, lastMealType: "breakfast" });
    });

    it("returns nulls for a favourite that has never been logged", async () => {
      vi.mocked(storage.nutrition.listFavorites).mockResolvedValue([
        { id: "f1", name: "Banana", lastQuantityG: null, lastMealType: null },
      ]);

      const res = await request(app).get("/api/v1/nutrition/favorites");

      expect(res.status).toBe(200);
      expect(res.body[0]).toMatchObject({ lastQuantityG: null, lastMealType: null });
    });

    it("removes a favorite, and 404s when it was not one", async () => {
      vi.mocked(storage.nutrition.removeFavorite).mockResolvedValue(true);
      expect((await request(app).delete("/api/v1/nutrition/favorites/f1")).status).toBe(200);

      // The client treats this 404 as success — un-starring something already
      // gone is not a failure worth surfacing.
      vi.mocked(storage.nutrition.removeFavorite).mockResolvedValue(false);
      expect((await request(app).delete("/api/v1/nutrition/favorites/f1")).status).toBe(404);
    });
  });

  describe("barcode (FR-2.1)", () => {
    it("resolves a barcode, 404 unknown, 400 bad code", async () => {
      vi.mocked(lookupBarcode).mockResolvedValue({ id: "f1" });
      expect((await request(app).post("/api/v1/nutrition/foods/barcode").send({ code: "3017620422003" })).status).toBe(200);

      vi.mocked(lookupBarcode).mockResolvedValue(null);
      expect((await request(app).post("/api/v1/nutrition/foods/barcode").send({ code: "3017620422003" })).status).toBe(404);

      expect((await request(app).post("/api/v1/nutrition/foods/barcode").send({ code: "abc" })).status).toBe(400);
    });
  });

  describe("custom foods (FR-2.2)", () => {
    it("creates / lists / updates custom foods", async () => {
      vi.mocked(storage.nutrition.createCustomFood).mockResolvedValue({ id: "c1" });
      expect((await request(app).post("/api/v1/nutrition/foods").send({ name: "My Food" })).status).toBe(201);

      vi.mocked(storage.nutrition.listCustomFoods).mockResolvedValue([{ id: "c1" }]);
      const list = await request(app).get("/api/v1/nutrition/foods/custom");
      expect(list.body).toHaveLength(1);

      vi.mocked(storage.nutrition.updateCustomFood).mockResolvedValue({ id: "c1" });
      expect((await request(app).patch("/api/v1/nutrition/foods/c1").send({ name: "Renamed" })).status).toBe(200);
      vi.mocked(storage.nutrition.updateCustomFood).mockResolvedValue(undefined);
      expect((await request(app).patch("/api/v1/nutrition/foods/x").send({ name: "Renamed" })).status).toBe(404);
    });

    it("toggles public sharing through the update path", async () => {
      vi.mocked(storage.nutrition.updateCustomFood).mockResolvedValue({ id: "c1", isPublic: true });
      const res = await request(app).patch("/api/v1/nutrition/foods/c1").send({ isPublic: true });
      expect(res.status).toBe(200);
      expect(storage.nutrition.updateCustomFood).toHaveBeenCalledWith(
        expect.any(String),
        "c1",
        expect.objectContaining({ isPublic: true }),
      );
    });

    it("deletes a custom food, 404 missing, 409 when referenced", async () => {
      vi.mocked(storage.nutrition.deleteCustomFood).mockResolvedValue(true);
      expect((await request(app).delete("/api/v1/nutrition/foods/c1")).status).toBe(200);

      vi.mocked(storage.nutrition.deleteCustomFood).mockResolvedValue(false);
      expect((await request(app).delete("/api/v1/nutrition/foods/x")).status).toBe(404);

      vi.mocked(storage.nutrition.deleteCustomFood).mockRejectedValue(
        new AppError(ErrorCode.CONFLICT, "referenced", 409),
      );
      expect((await request(app).delete("/api/v1/nutrition/foods/c1")).status).toBe(409);
    });

    it("does not let /foods/:id swallow /foods/custom", async () => {
      vi.mocked(storage.nutrition.listCustomFoods).mockResolvedValue([]);
      const res = await request(app).get("/api/v1/nutrition/foods/custom");
      expect(res.status).toBe(200);
      expect(storage.nutrition.listCustomFoods).toHaveBeenCalled();
      expect(getFoodWithServings).not.toHaveBeenCalled();
    });
  });

  describe("food detail + servings (FR-2.4)", () => {
    it("returns a food with servings, 404 if not visible", async () => {
      vi.mocked(getFoodWithServings).mockResolvedValue({ food: { id: "f1" }, servings: [] });
      const ok = await request(app).get("/api/v1/nutrition/foods/f1");
      expect(ok.status).toBe(200);
      expect(ok.body.food.id).toBe("f1");

      vi.mocked(getFoodWithServings).mockResolvedValue(null);
      expect((await request(app).get("/api/v1/nutrition/foods/missing")).status).toBe(404);
    });

    it("adds a personal portion to a visible food and removes a serving", async () => {
      vi.mocked(storage.nutrition.createServing).mockResolvedValue({ id: "s1" });
      expect((await request(app).post("/api/v1/nutrition/foods/c1/servings").send({ label: "1 cup", grams: 240 })).status).toBe(201);

      vi.mocked(storage.nutrition.createServing).mockResolvedValue(undefined);
      expect((await request(app).post("/api/v1/nutrition/foods/x/servings").send({ label: "1 cup", grams: 240 })).status).toBe(404);

      vi.mocked(storage.nutrition.deleteServing).mockResolvedValue(true);
      expect((await request(app).delete("/api/v1/nutrition/foods/c1/servings/s1")).status).toBe(200);
    });
  });

  describe("recipes (FR-2.3)", () => {
    const recipeView = {
      id: "r1",
      name: "Bowl",
      servings: 2,
      foodId: "bf",
      totalGrams: 300,
      perServing: { calories: 100, protein: 5, carb: 10, fat: 2, fiber: 1 },
      ingredients: [],
    };

    it("creates and returns the computed recipe", async () => {
      vi.mocked(storage.nutrition.createRecipe).mockResolvedValue({ id: "r1" });
      vi.mocked(storage.nutrition.getRecipeWithIngredients).mockResolvedValue(recipeView);
      const res = await request(app).post("/api/v1/nutrition/recipes").send({
        name: "Bowl",
        servings: 2,
        ingredients: [{ foodId: "f1", quantityG: 150 }],
      });
      expect(res.status).toBe(201);
      expect(res.body.id).toBe("r1");
    });

    it("400s a recipe with an unknown ingredient", async () => {
      vi.mocked(storage.nutrition.createRecipe).mockRejectedValue(
        new AppError(ErrorCode.VALIDATION_ERROR, "ingredient not found", 400),
      );
      const res = await request(app).post("/api/v1/nutrition/recipes").send({
        name: "X",
        servings: 1,
        ingredients: [{ foodId: "missing", quantityG: 100 }],
      });
      expect(res.status).toBe(400);
    });

    it("lists, gets (404 missing), and deletes recipes", async () => {
      vi.mocked(storage.nutrition.listRecipes).mockResolvedValue([{ id: "r1", name: "Bowl", servings: 2, foodId: "bf" }]);
      expect((await request(app).get("/api/v1/nutrition/recipes")).body).toHaveLength(1);

      vi.mocked(storage.nutrition.getRecipeWithIngredients).mockResolvedValue(recipeView);
      expect((await request(app).get("/api/v1/nutrition/recipes/r1")).status).toBe(200);

      vi.mocked(storage.nutrition.getRecipeWithIngredients).mockResolvedValue(null);
      expect((await request(app).get("/api/v1/nutrition/recipes/missing")).status).toBe(404);

      vi.mocked(storage.nutrition.deleteRecipe).mockResolvedValue(true);
      expect((await request(app).delete("/api/v1/nutrition/recipes/r1")).status).toBe(200);
    });
  });

  describe("Phase 3: session-fuelling (FR-3.1/3.2/3.4)", () => {
    const food = {
      id: "f1", source: "usda", sourceId: "1", name: "Banana", brand: null,
      servingSizeG: null, caloriesPer100g: 100, proteinPer100g: 10, carbPer100g: 20,
      fatPer100g: 5, fiberPer100g: 2, micros: null, createdByUserId: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const makeRow = (over: Record<string, unknown>) => ({
      id: "e1", userId: "test_user", foodId: "f1",
      loggedAt: new Date("2026-06-07T11:00:00Z"), logDate: "2026-06-07",
      quantityG: 100, mealType: "snack", entryMethod: "manual",
      rawInput: null, parseConfidence: null, pendingReview: false,
      createdAt: new Date(), updatedAt: new Date(), food, ...over,
    });

    it("404s for an unknown workout", async () => {
      vi.mocked(storage.workouts.getWorkoutLog).mockResolvedValue(undefined);
      expect((await request(app).get("/api/v1/nutrition/session-fuelling/missing")).status).toBe(404);
    });

    it("windows entries around a known start instant (usedStartTime true)", async () => {
      const startedAt = new Date("2026-06-07T12:00:00Z");
      vi.mocked(storage.workouts.getWorkoutLog).mockResolvedValue({ id: "w1", date: "2026-06-07", startedAt });
      vi.mocked(storage.nutrition.listEntriesWithFoodInWindow).mockResolvedValue([
        makeRow({ id: "pre", loggedAt: new Date("2026-06-07T11:00:00Z") }),
        makeRow({ id: "post", loggedAt: new Date("2026-06-07T13:00:00Z") }),
      ]);
      // The day fetch overlaps the window fetch ("pre" appears in both) and
      // adds a back-logged, noon-stamped entry whose tag names this session.
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([
        makeRow({ id: "pre", loggedAt: new Date("2026-06-07T11:00:00Z") }),
        makeRow({ id: "backlogged", mealType: "post_workout", loggedAt: new Date("2026-06-07T00:30:00Z") }),
      ]);

      const res = await request(app).get("/api/v1/nutrition/session-fuelling/w1");
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ workoutId: "w1", date: "2026-06-07", usedStartTime: true });
      expect(res.body.pre).toHaveLength(1);
      // Window "post" + the tag-attributed back-logged entry, de-duplicated.
      expect(res.body.post).toHaveLength(2);
      // 4h pre / 6h post windows around the captured start instant, plus the
      // session day's entries so same-day pre/post tags are never missed.
      expect(storage.nutrition.listEntriesWithFoodInWindow).toHaveBeenCalledWith(
        "test_user",
        new Date(startedAt.getTime() - 4 * 60 * 60 * 1000),
        new Date(startedAt.getTime() + 6 * 60 * 60 * 1000),
      );
      expect(storage.nutrition.listEntriesWithFoodForDate).toHaveBeenCalledWith("test_user", "2026-06-07");
    });

    it("falls back to the day's meal tags when startedAt is null (usedStartTime false)", async () => {
      vi.mocked(storage.workouts.getWorkoutLog).mockResolvedValue({ id: "w2", date: "2026-06-07", startedAt: null });
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([
        makeRow({ id: "pre", mealType: "pre_workout" }),
        makeRow({ id: "post", mealType: "post_workout" }),
      ]);

      const res = await request(app).get("/api/v1/nutrition/session-fuelling/w2");
      expect(res.status).toBe(200);
      expect(res.body.usedStartTime).toBe(false);
      expect(res.body.pre).toHaveLength(1);
      expect(res.body.post).toHaveLength(1);
      expect(storage.nutrition.listEntriesWithFoodForDate).toHaveBeenCalledWith("test_user", "2026-06-07");
      expect(storage.nutrition.listEntriesWithFoodInWindow).not.toHaveBeenCalled();
    });
  });

  describe("Phase 3: block view (FR-3.3)", () => {
    beforeEach(() => {
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getTrainingLoadSets).mockResolvedValue([]);
      vi.mocked(storage.analytics.getExerciseLoadTags).mockResolvedValue([]);
      vi.mocked(storage.nutrition.listEntriesWithFoodForDateRange).mockResolvedValue([]);
      vi.mocked(storage.nutrition.listTargets).mockResolvedValue([]);
    });

    it("decorates points with the day's carb target, RPE and compliance (Roadmap G)", async () => {
      vi.mocked(storage.nutrition.listTargets).mockResolvedValue([
        {
          effectiveFrom: "2026-06-01", calories: 2000, proteinG: 150, carbG: 250, fatG: 60,
          periodizationEnabled: false, referenceUtss: null, carbGramsPerUtss: null,
        },
      ] as never);
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
        { date: "2026-06-02", rpe: 7, compliancePct: 84, duration: 60, focus: "Strength", mainWorkout: "5x5" },
      ] as never);

      const res = await request(app).get("/api/v1/nutrition/block?from=2026-06-01&to=2026-06-02");

      expect(res.status).toBe(200);
      const jun2 = res.body.points.find((p: { date: string }) => p.date === "2026-06-02");
      expect(jun2).toMatchObject({ carbTargetG: 250, avgRpe: 7, compliancePct: 84 });
      const jun1 = res.body.points.find((p: { date: string }) => p.date === "2026-06-01");
      expect(jun1).toMatchObject({ carbTargetG: 250, avgRpe: null, compliancePct: null });
      // The comparison comes with the points; with no food logged there is no day to score.
      expect(res.body.correlation).toMatchObject({
        status: "insufficient_data",
        rpe: null,
        compliance: null,
        eligibleDays: 0,
        carbHitPct: 90,
        reasonCodes: ["no_eligible_days"],
      });
    });

    it("merges intake and training load into zero-filled daily points", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDateRange).mockResolvedValue([
        makeLogRow(
          {
            userId: "test_user",
            loggedAt: new Date("2026-06-02T12:00:00Z"),
            logDate: "2026-06-02",
            mealType: "lunch",
          },
          { name: "Banana" },
        ),
      ]);

      const res = await request(app).get("/api/v1/nutrition/block?from=2026-06-01&to=2026-06-03");
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ from: "2026-06-01", to: "2026-06-03" });
      expect(res.body.points).toHaveLength(3);
      const jun2 = res.body.points.find((p: { date: string }) => p.date === "2026-06-02");
      expect(jun2).toMatchObject({ calories: 100, protein: 10, utss: 0 });
      expect(storage.nutrition.listEntriesWithFoodForDateRange).toHaveBeenCalledWith(
        "test_user", "2026-06-01", "2026-06-03",
      );
    });

    it("defaults `to` to the user's local today when omitted", async () => {
      // Relative to now: a from-only range is span-capped once `to` resolves (PF1).
      const from = addDaysToISODate(toIsoDateUtc(new Date()), -30);
      const res = await request(app).get(`/api/v1/nutrition/block?from=${from}`);
      expect(res.status).toBe(200);
      expect(res.body.from).toBe(from);
      expect(res.body.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("400s on a missing or invalid from", async () => {
      expect((await request(app).get("/api/v1/nutrition/block")).status).toBe(400);
      expect((await request(app).get("/api/v1/nutrition/block?from=not-a-date")).status).toBe(400);
    });
  });

  describe("Phase 4: natural-language logging (FR-4.1)", () => {
    it("parses a meal description into reviewed suggestions", async () => {
      vi.mocked(parseMealFromText).mockResolvedValue({ items: [], warnings: ["assumed large eggs"] });
      vi.mocked(resolveAndPreview).mockResolvedValue({
        items: [
          {
            name: "egg, scrambled",
            quantityG: 100,
            displayAmount: "2 eggs",
            mealType: "breakfast",
            confidence: 92,
            foodId: "f1",
            // Matched to another athlete's public custom food (P16).
            food: { id: "f1", createdByUserId: "user_other" } as never,
            nutrition: { calories: 150, protein: 10, carb: 1, fat: 11, fiber: 0 },
          },
        ],
        warnings: ["assumed large eggs"],
      });

      const res = await request(app).post("/api/v1/nutrition/parse/text").send({ text: "2 eggs" });
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].foodId).toBe("f1");
      expect(res.body.items[0].food).toEqual({ id: "f1", createdByUserId: null });
      expect(res.body.rawInput).toBe("2 eggs");
      expect(parseMealFromText).toHaveBeenCalledWith("2 eggs", "test_user");
    });

    it("400s when the text is missing", async () => {
      expect((await request(app).post("/api/v1/nutrition/parse/text").send({})).status).toBe(400);
      expect(parseMealFromText).not.toHaveBeenCalled();
    });

    it("logs a reviewed batch, deriving logDate from the user's timezone", async () => {
      vi.mocked(storage.nutrition.getVisibleFoodsByIds).mockResolvedValue(
        new Map([
          ["f1", { id: "f1" }],
          ["f2", { id: "f2" }],
        ]),
      );
      vi.mocked(storage.nutrition.createLogEntriesBatch).mockResolvedValue([
        { id: "e1" },
        { id: "e2" },
      ] as never);

      const res = await request(app).post("/api/v1/nutrition/logs/batch").send({
        entryMethod: "nl",
        rawInput: "2 eggs and toast",
        loggedAt: "2026-06-07T02:30:00Z", // Chicago (UTC-5 in June) → previous local day
        items: [
          { foodId: "f1", quantityG: 100, mealType: "breakfast", parseConfidence: 92 },
          { foodId: "f2", quantityG: 30, mealType: "breakfast" },
        ],
      });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ created: 2, logDate: "2026-06-06" });
      expect(storage.nutrition.createLogEntriesBatch).toHaveBeenCalledWith(
        "test_user",
        expect.objectContaining({ entryMethod: "nl", rawInput: "2 eggs and toast", logDate: "2026-06-06" }),
      );
    });

    it("404s a batch referencing a food not visible to the user", async () => {
      vi.mocked(storage.nutrition.getVisibleFoodsByIds).mockResolvedValue(new Map() as never);
      const res = await request(app).post("/api/v1/nutrition/logs/batch").send({
        entryMethod: "nl",
        loggedAt: "2026-06-07T12:00:00Z",
        items: [{ foodId: "ghost", quantityG: 100, mealType: "lunch" }],
      });
      expect(res.status).toBe(404);
      expect(storage.nutrition.createLogEntriesBatch).not.toHaveBeenCalled();
    });

    it("400s a batch with no items", async () => {
      const res = await request(app).post("/api/v1/nutrition/logs/batch").send({
        entryMethod: "nl",
        loggedAt: "2026-06-07T12:00:00Z",
        items: [],
      });
      expect(res.status).toBe(400);
    });
  });

  describe("Phase 5: targets (FR-5.2)", () => {
    it("returns the current target (for today) plus history", async () => {
      vi.mocked(storage.nutrition.getCurrentTarget).mockResolvedValue({ id: "t1", calories: 2000 });
      vi.mocked(storage.nutrition.listTargets).mockResolvedValue([{ id: "t1" }, { id: "t0" }] as never);

      const res = await request(app).get("/api/v1/nutrition/targets");
      expect(res.status).toBe(200);
      expect(res.body.current).toMatchObject({ id: "t1", calories: 2000 });
      expect(res.body.history).toHaveLength(2);
    });

    it("creates a target, defaulting effectiveFrom to the user's local today", async () => {
      vi.mocked(storage.nutrition.createTarget).mockResolvedValue({ id: "t1" });
      const res = await request(app)
        .post("/api/v1/nutrition/targets")
        .send({ calories: 2200, proteinG: 160 });

      expect(res.status).toBe(201);
      expect(storage.nutrition.createTarget).toHaveBeenCalledWith(
        "test_user",
        expect.objectContaining({ calories: 2200, proteinG: 160, effectiveFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }),
      );
    });

    it("400s when no target field is set", async () => {
      const res = await request(app).post("/api/v1/nutrition/targets").send({});
      expect(res.status).toBe(400);
      expect(storage.nutrition.createTarget).not.toHaveBeenCalled();
    });
  });

  describe("Phase 5: micros (FR-5.1)", () => {
    it("returns the day's micronutrient summary vs RDI", async () => {
      vi.mocked(storage.nutrition.listEntriesWithFoodForDate).mockResolvedValue([
        makeLogRow(
          { userId: "test_user", quantityG: 200 },
          {
            name: "Salty",
            proteinPer100g: 1,
            carbPer100g: 1,
            fatPer100g: 1,
            fiberPer100g: 0,
            micros: { sodium: 1000 },
          },
        ),
      ] as never);

      const res = await request(app).get("/api/v1/nutrition/micros?date=2026-06-07");
      expect(res.status).toBe(200);
      expect(res.body.date).toBe("2026-06-07");
      // 200g × 1000mg/100g = 2000mg sodium → 87% of the 2300mg RDI.
      expect(res.body.micros.find((m: { key: string }) => m.key === "sodium")).toMatchObject({
        amount: 2000,
        pctRdi: 87,
      });
    });
  });

  describe("Phase 5: AI insights (FR-5.3)", () => {
    it("returns insights:null when none have been generated", async () => {
      vi.mocked(storage.analyticsResults.get).mockResolvedValue(undefined);
      const res = await request(app).get("/api/v1/nutrition/insights");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ insights: null });
    });

    it("returns the stored analysis with generatedAt + stale flag", async () => {
      vi.mocked(storage.analyticsResults.get).mockResolvedValue({
        payload: { insights: "# Eat up", generatedAt: "2026-06-01T00:00:00.000Z" },
        generatedAt: new Date("2026-06-01T00:00:00.000Z"),
        lastWorkoutDateAtGeneration: "2026-06-01",
        entryCountAtGeneration: 10,
      });
      // The athlete has logged since the analysis was generated.
      vi.mocked(getNutritionAnchor).mockResolvedValue({ latestDate: "2026-06-07", entryCount: 12 });

      const res = await request(app).get("/api/v1/nutrition/insights");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ insights: "# Eat up", generatedAt: "2026-06-01T00:00:00.000Z", stale: true });
    });

    it("regenerates on POST", async () => {
      vi.mocked(regenerateAndStoreNutritionInsights).mockResolvedValue({
        insights: "# Fresh",
        generatedAt: "2026-06-07T00:00:00.000Z",
      });
      const res = await request(app).post("/api/v1/nutrition/insights").send({});
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ insights: "# Fresh", stale: false });
      expect(regenerateAndStoreNutritionInsights).toHaveBeenCalledWith("test_user");
    });
  });

  describe("feature flag gate", () => {
    // The suite runs with the production default (NUTRITION_ENABLED=true) so
    // every other test exercises the shipped wiring; this is the one test ABOUT
    // the OFF state, so it flips the flag itself. The gate reads env per
    // request, so a runtime toggle is enough — no module re-import needed.
    const shippedFlag = env.NUTRITION_ENABLED;
    beforeEach(() => {
      env.NUTRITION_ENABLED = "false";
    });
    afterEach(() => {
      env.NUTRITION_ENABLED = shippedFlag;
    });

    it("404s every route when the flag is off", async () => {
      const gatedApp = createTestApp(nutritionIndexRouter);
      expect((await request(gatedApp).get("/api/v1/nutrition/foods/recent")).status).toBe(404);
      expect((await request(gatedApp).post("/api/v1/nutrition/logs").send({})).status).toBe(404);
      expect((await request(gatedApp).post("/api/v1/nutrition/foods/barcode").send({ code: "3017620422003" })).status).toBe(404);
      expect((await request(gatedApp).get("/api/v1/nutrition/session-fuelling/w1")).status).toBe(404);
      expect((await request(gatedApp).get("/api/v1/nutrition/block?from=2026-06-01")).status).toBe(404);
      expect((await request(gatedApp).post("/api/v1/nutrition/parse/text").send({ text: "eggs" })).status).toBe(404);
      expect(
        (await request(gatedApp).post("/api/v1/nutrition/parse/photo").send({ imageBase64: "/9j/4AAAAAAAAAAA", mimeType: "image/jpeg" })).status,
      ).toBe(404);
      expect(
        (await request(gatedApp).post("/api/v1/nutrition/parse/label").send({ imageBase64: "/9j/4AAAAAAAAAAA", mimeType: "image/jpeg" })).status,
      ).toBe(404);
      expect((await request(gatedApp).post("/api/v1/nutrition/logs/batch").send({})).status).toBe(404);
      expect((await request(gatedApp).get("/api/v1/nutrition/targets")).status).toBe(404);
      expect((await request(gatedApp).post("/api/v1/nutrition/targets").send({ calories: 2000 })).status).toBe(404);
      expect((await request(gatedApp).get("/api/v1/nutrition/micros")).status).toBe(404);
      expect((await request(gatedApp).get("/api/v1/nutrition/insights")).status).toBe(404);
      expect((await request(gatedApp).post("/api/v1/nutrition/insights").send({})).status).toBe(404);
    });
  });
});

// PF1 (CODEBASE_ANALYSIS_2026-10-03): both range endpoints zero-fill one point
// per day synchronously, so the span (explicit, or with `to` defaulted to the
// athlete's local today) is capped and the calendar bounded. A separate
// top-level suite for the max-lines-per-function reason given below.
describe.each(["/api/v1/nutrition/block", "/api/v1/nutrition/summary-range"])(
  "nutrition range bounds (PF1): %s",
  (path) => {
    let app: express.Express;
    // 12:00Z is 07:00 in Chicago, so the athlete's local today is the same date.
    const today = "2026-06-10";

    beforeEach(() => {
      vi.resetAllMocks();
      clearRateLimitBuckets();
      app = buildApp();
      // Fake only Date so supertest's real timers keep running.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(`${today}T12:00:00Z`));
      vi.mocked(storage.users.getUser).mockResolvedValue({ userTimezone: "America/Chicago" } as never);
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
      vi.mocked(storage.analytics.getTrainingLoadSets).mockResolvedValue([]);
      vi.mocked(storage.analytics.getExerciseLoadTags).mockResolvedValue([]);
      vi.mocked(storage.nutrition.listEntriesWithFoodForDateRange).mockResolvedValue([]);
      vi.mocked(storage.nutrition.listTargets).mockResolvedValue([]);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("serves an explicit range of exactly the cap", async () => {
      const to = addDaysToISODate("2025-01-01", NUTRITION_RANGE_MAX_DAYS - 1);
      const res = await request(app).get(`${path}?from=2025-01-01&to=${to}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ from: "2025-01-01", to });
    });

    it("serves a from-only range of exactly the cap, `to` defaulting to the athlete's today", async () => {
      const from = addDaysToISODate(today, -(NUTRITION_RANGE_MAX_DAYS - 1));
      const res = await request(app).get(`${path}?from=${from}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ from, to: today });
    });

    it.each([
      ["from after to", "from=2026-06-02&to=2026-06-01"],
      ["a from after the athlete's today with no to", "from=2026-06-11"],
      ["a far-future one-day range", "from=9999-12-31&to=9999-12-31"],
      ["an ancient from with no to", "from=0001-01-01"],
    ])("400s on %s before reading anything", async (_label, query) => {
      const res = await request(app).get(`${path}?${query}`);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: "VALIDATION_ERROR", details: { issues: expect.any(Array) } });
      expect(storage.nutrition.listEntriesWithFoodForDateRange).not.toHaveBeenCalled();
      expect(storage.analytics.getWorkoutLogsByDateRange).not.toHaveBeenCalled();
    });

    const overCap: Array<[string, string]> = [
      ["an explicit span one day over the cap", `from=2025-01-01&to=${addDaysToISODate("2025-01-01", NUTRITION_RANGE_MAX_DAYS)}`],
      ["a from-only span one day over the cap", `from=${addDaysToISODate(today, -NUTRITION_RANGE_MAX_DAYS)}`],
    ];

    if (path === "/api/v1/nutrition/block") {
      it.each(overCap)("400s on %s before reading anything", async (_label, query) => {
        const res = await request(app).get(`${path}?${query}`);
        expect(res.status).toBe(400);
        expect(storage.nutrition.listEntriesWithFoodForDateRange).not.toHaveBeenCalled();
      });
    } else {
      it.each(overCap)("narrows %s to the cap instead of refusing it", async (_label, query) => {
        const res = await request(app).get(`${path}?${query}`);
        expect(res.status).toBe(200);
        expect(res.body.days).toHaveLength(NUTRITION_RANGE_MAX_DAYS);
        expect(res.body.to).toBe(addDaysToISODate(res.body.from, NUTRITION_RANGE_MAX_DAYS - 1));
      });

      it("narrows a years-wide range to the cap centred on the athlete's today", async () => {
        const res = await request(app).get(`${path}?from=2020-01-01&to=2030-12-31`);
        expect(res.status).toBe(200);
        const half = (NUTRITION_RANGE_MAX_DAYS - 1) / 2;
        expect(res.body).toMatchObject({ from: addDaysToISODate(today, -half), to: addDaysToISODate(today, half) });
        expect(storage.nutrition.listEntriesWithFoodForDateRange).toHaveBeenCalledWith(
          expect.any(String),
          addDaysToISODate(today, -half),
          addDaysToISODate(today, half),
        );
      });

      it("keeps a wide range wholly in the past to its newest end", async () => {
        const res = await request(app).get(`${path}?from=2020-01-01&to=2024-12-31`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ from: addDaysToISODate("2024-12-31", -(NUTRITION_RANGE_MAX_DAYS - 1)), to: "2024-12-31" });
      });
    }
  },
);

// Kept as a separate top-level suite (not nested in "nutrition routes") so the
// outer describe callback stays under the max-lines-per-function limit.
describe("nutrition photo meal parsing (FR-4.1)", () => {
  let app: express.Express;

  beforeEach(() => {
    vi.resetAllMocks();
    clearRateLimitBuckets();
    app = buildApp();
  });

  it("parses a meal photo into reviewed suggestions", async () => {
    vi.mocked(parseMealFromPhoto).mockResolvedValue({ items: [], warnings: [] });
    vi.mocked(resolveAndPreview).mockResolvedValue({
      items: [
        {
          name: "egg, scrambled",
          quantityG: 100,
          displayAmount: "2 eggs",
          mealType: "breakfast",
          confidence: 88,
          foodId: "f1",
          food: { id: "f1", createdByUserId: "user_other" } as never,
          nutrition: { calories: 150, protein: 10, carb: 1, fat: 11, fiber: 0 },
        },
      ],
      warnings: [],
    });

    const res = await request(app)
      .post("/api/v1/nutrition/parse/photo")
      .send({ imageBase64: "/9j/4AAAAAAAAAAA", mimeType: "image/jpeg" });

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].foodId).toBe("f1");
    // Another athlete's owner id is stripped, as on the text parse (P16).
    expect(res.body.items[0].food).toEqual({ id: "f1", createdByUserId: null });
    // No source text for a photo — rawInput is a short marker.
    expect(res.body.rawInput).toBe("[photo]");
    expect(parseMealFromPhoto).toHaveBeenCalledWith("/9j/4AAAAAAAAAAA", "image/jpeg", "test_user");
  });

  it("400s a photo parse with an unsupported mimeType", async () => {
    const res = await request(app)
      .post("/api/v1/nutrition/parse/photo")
      .send({ imageBase64: "ZmFrZQ==", mimeType: "image/gif" });
    expect(res.status).toBe(400);
    expect(parseMealFromPhoto).not.toHaveBeenCalled();
  });

  it("400s a photo parse with a missing image", async () => {
    const res = await request(app).post("/api/v1/nutrition/parse/photo").send({ mimeType: "image/jpeg" });
    expect(res.status).toBe(400);
    expect(parseMealFromPhoto).not.toHaveBeenCalled();
  });
});

// Separate top-level suite for the same max-lines-per-function reason as above.
describe("nutrition label parsing (label scan)", () => {
  let app: express.Express;

  beforeEach(() => {
    vi.resetAllMocks();
    clearRateLimitBuckets();
    app = buildApp();
  });

  it("transcribes a label photo into a review payload", async () => {
    vi.mocked(parseNutritionLabel).mockResolvedValue(OAT_BAR_LABEL_SCAN);

    const res = await request(app)
      .post("/api/v1/nutrition/parse/label")
      .send({ imageBase64: "/9j/4AAAAAAAAAAA", mimeType: "image/jpeg" });

    expect(res.status).toBe(200);
    expect(res.body.label.productName).toBe("Oat Bar");
    expect(res.body.suggestion.caloriesPer100g).toBe(400);
    expect(parseNutritionLabel).toHaveBeenCalledWith("/9j/4AAAAAAAAAAA", "image/jpeg", "test_user");
  });

  it("passes through the no-readable-label outcome as 200", async () => {
    vi.mocked(parseNutritionLabel).mockResolvedValue({ label: null, suggestion: null, warnings: [] });
    const res = await request(app)
      .post("/api/v1/nutrition/parse/label")
      .send({ imageBase64: "/9j/4AAAAAAAAAAA", mimeType: "image/jpeg" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ label: null, suggestion: null, warnings: [] });
  });

  it("400s a label parse with an unsupported mimeType", async () => {
    const res = await request(app)
      .post("/api/v1/nutrition/parse/label")
      .send({ imageBase64: "ZmFrZQ==", mimeType: "image/gif" });
    expect(res.status).toBe(400);
    expect(parseNutritionLabel).not.toHaveBeenCalled();
  });

  it("400s a label parse with a missing image", async () => {
    const res = await request(app).post("/api/v1/nutrition/parse/label").send({ mimeType: "image/jpeg" });
    expect(res.status).toBe(400);
    expect(parseNutritionLabel).not.toHaveBeenCalled();
  });
});
