import type { PlanDay } from "@shared/schema";
import * as csvParse from "csv-parse/sync";
import { afterEach, beforeEach,describe, expect, it, vi } from "vitest";

import { createMockPlanDay,createMockTrainingPlan, createMockTrainingPlanWithDays } from "../../test/factories";
import { db } from "../db";
import { logger } from "../logger";
import { samplePlanDays } from "../samplePlan";
import { storage } from "../storage";
import { releaseStravaActivityInTx, stripStravaActivityLabel } from "./deviceActivityLink";
import { createSamplePlan, importPlanFromCSV, updatePlanDayRecordingMove, updatePlanDayStatus, updatePlanDayWithCleanup,validateAndMapCSVRows } from "./planService";
import { ADHERENCE_RESET } from "./workoutService/adherence";

vi.mock("csv-parse/sync", () => {
  return {
    parse: vi.fn(),
  };
});

const { transactionMock } = vi.hoisted(() => ({ transactionMock: vi.fn<typeof db.transaction>() }));

vi.mock("../db", () => {
  return {
    db: {
      transaction: transactionMock,
    },
  };
});

const { createTrainingPlan, createPlanDays, getTrainingPlan } = vi.hoisted(() => ({
  createTrainingPlan: vi.fn(),
  createPlanDays: vi.fn(),
  getTrainingPlan: vi.fn(),
}));

// The same functions as `storage.plans.getPlanDay` etc., held directly so the
// tests below don't detach methods from `storage` to stub or assert on them.
const { getPlanDayMock, updatePlanDayMock, getUserMock } = vi.hoisted(() => ({
  getPlanDayMock: vi.fn<typeof storage.plans.getPlanDay>(),
  updatePlanDayMock: vi.fn<typeof storage.plans.updatePlanDay>(),
  getUserMock: vi.fn<typeof storage.users.getUser>(),
}));

// We'll mock the storage module to avoid interacting with the database
vi.mock("../storage", () => {
  return {
    storage: {
    plans: {
      createTrainingPlan,
      createPlanDays,
      getTrainingPlan,
      getPlanDay: getPlanDayMock,
      updatePlanDay: updatePlanDayMock,
      deleteTrainingPlan: vi.fn(),
      keepAwaitingCoachAfterMiss: vi.fn(),
    },
    users: {
      getUser: getUserMock,
    },
  },
  };
});

// The reopen path hands a linked recording to the device-link service; its
// row-building is covered in deviceActivityLink.test.ts, so here it is a spy.
// The week-and-weekday lookup a move makes is covered in planSlot.test.ts;
// here it answers "nothing to change" unless a test says otherwise.
const { planSlotForMoveMock } = vi.hoisted(() => ({
  planSlotForMoveMock: vi.fn(),
}));
vi.mock("../storage/planSlot", () => ({ planSlotForMove: planSlotForMoveMock }));

// What a move records for the coach's record is covered in planDayMoves.test.ts
// and the storage integration test; here it is a spy.
const { recordPlanDayMoveMock } = vi.hoisted(() => ({ recordPlanDayMoveMock: vi.fn() }));
vi.mock("./planDayMoves", () => ({ recordPlanDayMove: recordPlanDayMoveMock }));

vi.mock("./deviceActivityLink", () => ({
  releaseStravaActivityInTx: vi.fn(),
  stripStravaActivityLabel: vi.fn(),
}));

vi.mock("../queue", () => {
  return {
    queue: {
      send: vi.fn().mockResolvedValue(undefined),
      sendDebounced: vi.fn().mockResolvedValue(null),
    },
    DEFAULT_JOB_OPTIONS: {
      retryLimit: 3,
      retryBackoff: true,
      expireInSeconds: 3600,
    },
  };
});

/** What a storage call resolves to when no row matched: the day is gone. */
const NO_ROW = undefined;

describe("planService", () => {
  describe("importPlanFromCSV", () => {
    let loggerErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.clearAllMocks();
      // Suppress logger.error in tests but keep track of calls
      loggerErrorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    });

    it("should catch and log CSV parse errors, resulting in an empty rows error", async () => {
      const mockError = new Error("Mock CSV Parse Error");
      vi.mocked(csvParse.parse).mockImplementation(() => {
        throw mockError;
      });

      const invalidCSV = "invalid,csv,data";
      const userId = "test-user-id";

      await expect(importPlanFromCSV(invalidCSV, userId)).rejects.toThrow("No valid rows found in CSV");

      expect(csvParse.parse).toHaveBeenCalledWith(invalidCSV, expect.any(Object));
      expect(loggerErrorSpy).toHaveBeenCalledWith({ err: mockError }, "CSV parse error:");
    });

    it("rejects CSVs containing unrecognized day names before touching the database", async () => {
      vi.mocked(csvParse.parse).mockReturnValue([
        { Week: "1", Day: "Mondy", Focus: "Strength", "Main Workout": "Squats" },
      ]);

      await expect(importPlanFromCSV("x", "u1")).rejects.toThrow(
        /unrecognized Day values.*Mondy/i,
      );

      expect(storage.plans.createTrainingPlan).not.toHaveBeenCalled();
      expect(storage.plans.createPlanDays).not.toHaveBeenCalled();
    });

    it("rejects CSVs whose week span exceeds the 52-week cap before touching the database", async () => {
      vi.mocked(csvParse.parse).mockReturnValue([
        { Week: "1", Day: "Monday", Focus: "F", "Main Workout": "W" },
        { Week: "2024", Day: "Monday", Focus: "F", "Main Workout": "W" },
      ]);

      await expect(importPlanFromCSV("x", "u1")).rejects.toThrow(
        /exceeds the 52-week maximum/i,
      );

      expect(storage.plans.createTrainingPlan).not.toHaveBeenCalled();
    });

    it("canonicalizes mixed-case day names to title case on import", async () => {
      vi.mocked(csvParse.parse).mockReturnValue([
        { Week: "1", Day: "monday", Focus: "F", "Main Workout": "W" },
        { Week: "1", Day: "TUESDAY", Focus: "F", "Main Workout": "W" },
      ]);
      vi.mocked(storage.plans.createTrainingPlan).mockResolvedValue(
        createMockTrainingPlan({ id: "plan-1", userId: "u1" }),
      );
      vi.mocked(storage.plans.createPlanDays).mockResolvedValue([] as PlanDay[]);
      vi.mocked(storage.plans.getTrainingPlan).mockResolvedValue(
        createMockTrainingPlanWithDays({ id: "plan-1", userId: "u1" }),
      );

      await importPlanFromCSV("x", "u1");

      const call = vi.mocked(storage.plans.createPlanDays).mock.calls[0][0];
      expect(call.map((d) => d.dayName)).toEqual(["Monday", "Tuesday"]);
    });
  });

  describe("createSamplePlan", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    // Onboarding's goal and race date used to be dropped for template users
    // (onboarding audit M3).
    it("keeps a goal and race date given at creation", async () => {
      createTrainingPlan.mockResolvedValue(createMockTrainingPlan({ id: "tpl-1", userId: "u-1" }));
      createPlanDays.mockResolvedValue([]);
      getTrainingPlan.mockResolvedValue(createMockTrainingPlanWithDays({ id: "tpl-1", userId: "u-1" }));

      await createSamplePlan("u-1", { goal: "Complete HYROX Open", raceDate: "2026-11-15" });

      expect(createTrainingPlan).toHaveBeenCalledWith(
        expect.objectContaining({ goal: "Complete HYROX Open", raceDate: "2026-11-15" }),
      );
    });

    it("should create a sample plan and its days correctly", async () => {
      const userId = "test-user-id";
      const mockPlanId = "mock-plan-id";
      const mockFullPlan = createMockTrainingPlanWithDays({
        id: mockPlanId,
        userId,
        name: "8-Week Functional Fitness Plan",
      });

      // Mock the storage functions
      vi.mocked(storage.plans.createTrainingPlan).mockResolvedValue(createMockTrainingPlan({
        id: mockPlanId,
        userId,
        name: "8-Week Functional Fitness Plan",
        sourceFileName: null,
        totalWeeks: 8,
      }));

      vi.mocked(storage.plans.createPlanDays).mockResolvedValue([] as PlanDay[]);
      vi.mocked(storage.plans.getTrainingPlan).mockResolvedValue(mockFullPlan);

      const result = await createSamplePlan(userId);

      // Verify createTrainingPlan was called with correct parameters
      expect(storage.plans.createTrainingPlan).toHaveBeenCalledTimes(1);
      expect(storage.plans.createTrainingPlan).toHaveBeenCalledWith({
        userId,
        name: "8-Week Functional Fitness Plan",
        sourceFileName: null,
        totalWeeks: 8,
        goal: null,
        raceDate: null,
      });

      // Verify createPlanDays was called with correct parameters
      expect(storage.plans.createPlanDays).toHaveBeenCalledTimes(1);

      const expectedDays = samplePlanDays.map((d) => ({
        planId: mockPlanId,
        weekNumber: d.week,
        dayName: d.day,
        focus: d.focus,
        mainWorkout: d.main,
        accessory: d.accessory,
        notes: d.notes,
        status: "planned",
      }));

      expect(storage.plans.createPlanDays).toHaveBeenCalledWith(expectedDays);

      // Verify getTrainingPlan was called
      expect(storage.plans.getTrainingPlan).toHaveBeenCalledTimes(1);
      expect(storage.plans.getTrainingPlan).toHaveBeenCalledWith(mockPlanId, userId);

      // Verify the returned result
      expect(result).toEqual(mockFullPlan);
    });
  });

  describe("validateAndMapCSVRows", () => {
    it("should return an empty array if records is not an array", () => {
      expect(validateAndMapCSVRows(null as unknown as unknown[])).toEqual([]);
      expect(validateAndMapCSVRows(undefined as unknown as unknown[])).toEqual([]);
      expect(validateAndMapCSVRows("not an array" as unknown as unknown[])).toEqual([]);
      expect(validateAndMapCSVRows({} as unknown as unknown[])).toEqual([]);
    });

    it("should map a complete record correctly", () => {
      const records = [{
        Week: "1",
        Day: "Monday",
        Focus: "Strength",
        "Main Workout": "Squats",
        "Accessory/Engine Work": "Lunges",
        Accessory: "Calf Raises",
        Notes: "Go heavy"
      }];

      const result = validateAndMapCSVRows(records);

      expect(result).toEqual([{
        Week: "1",
        Day: "Monday",
        Focus: "Strength",
        "Main Workout": "Squats",
        "Accessory/Engine Work": "Lunges",
        Accessory: "Calf Raises",
        Notes: "Go heavy"
      }]);
    });

    it("should handle missing properties by defaulting to empty strings", () => {
      const records = [{
        Week: "2",
        Day: "Tuesday"
        // Missing Focus, Main Workout, Accessory/Engine Work, Accessory, Notes
      }];

      const result = validateAndMapCSVRows(records);

      expect(result).toEqual([{
        Week: "2",
        Day: "Tuesday",
        Focus: "",
        "Main Workout": "",
        "Accessory/Engine Work": "",
        Accessory: "",
        Notes: ""
      }]);
    });

    it("should convert numeric or non-string values to strings", () => {
      const records = [{
        Week: 3,
        Day: { name: "Wednesday" },
        Focus: null,
        "Main Workout": undefined,
        "Accessory/Engine Work": 100,
        Accessory: false,
        Notes: []
      }];

      const result = validateAndMapCSVRows(records);

      expect(result).toEqual([{
        Week: "3",
        Day: "",
        Focus: "",
        "Main Workout": "",
        "Accessory/Engine Work": "100",
        Accessory: "",
        Notes: ""
      }]);
    });

    it("should ignore unexpected extra properties", () => {
      const records = [{
        Week: "4",
        Day: "Thursday",
        ExtraField: "Should be ignored",
        AnotherOne: 123
      }];

      const result = validateAndMapCSVRows(records);

      expect(result).toEqual([{
        Week: "4",
        Day: "Thursday",
        Focus: "",
        "Main Workout": "",
        "Accessory/Engine Work": "",
        Accessory: "",
        Notes: ""
      }]);
    });
  });

  describe("updatePlanDayWithCleanup", () => {
    const dayId = "test-day-id";
    const userId = "test-user-id";

    beforeEach(() => {
      vi.clearAllMocks();
    });

    // In the structured-exercise-first model, exercise_sets are an owned
    // entity independent of the free-text prescription. Updating mainWorkout
    // no longer cascades to delete the linked log's exercise_sets; the
    // helper now just delegates to storage.plans.updatePlanDay for every
    // field (including mainWorkout). The /reparse endpoint is the explicit
    // path when the athlete wants structured rows regenerated from text.

    it("delegates to storage.plans.updatePlanDay when only non-prescription fields change", async () => {
      const updates = { focus: "New Focus" };
      const expectedResult = createMockPlanDay({ id: dayId, focus: "New Focus" });
      vi.mocked(storage.plans.updatePlanDay).mockResolvedValue(expectedResult);

      const result = await updatePlanDayWithCleanup(dayId, updates, userId);

      expect(storage.plans.updatePlanDay).toHaveBeenCalledTimes(1);
      expect(storage.plans.updatePlanDay).toHaveBeenCalledWith(dayId, updates, userId);
      expect(db.transaction).not.toHaveBeenCalled();
      expect(result).toEqual(expectedResult);
    });

    it("does not delete exercise_sets when mainWorkout is updated", async () => {
      const updates = { mainWorkout: "New Workout" };
      const expectedResult = createMockPlanDay({ id: dayId, mainWorkout: "New Workout" });
      vi.mocked(storage.plans.updatePlanDay).mockResolvedValue(expectedResult);

      const result = await updatePlanDayWithCleanup(dayId, updates, userId);

      expect(storage.plans.updatePlanDay).toHaveBeenCalledTimes(1);
      expect(storage.plans.updatePlanDay).toHaveBeenCalledWith(dayId, updates, userId);
      expect(db.transaction).not.toHaveBeenCalled();
      expect(result).toEqual(expectedResult);
    });

    it("returns undefined when storage reports the plan day doesn't exist", async () => {
      const updates = { mainWorkout: "New Workout" };
      vi.mocked(storage.plans.updatePlanDay).mockResolvedValue(undefined);

      const result = await updatePlanDayWithCleanup(dayId, updates, userId);

      expect(storage.plans.updatePlanDay).toHaveBeenCalledTimes(1);
      expect(result).toBeUndefined();
    });
  });

  describe("updatePlanDayStatus", () => {
    const dayId = "test-day-id";
    const userId = "test-user-id";

    beforeEach(() => {
      vi.clearAllMocks();
    });

    type MockTx = {
      select: ReturnType<typeof vi.fn>;
      delete: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      deleteWhere: ReturnType<typeof vi.fn>;
      updateSet: ReturnType<typeof vi.fn>;
      updateWhere: ReturnType<typeof vi.fn>;
      updateReturning: ReturnType<typeof vi.fn>;
    };

    // Wire up a tx that supports the shapes planService uses:
    //   1. select({...}).from(planDays).innerJoin(trainingPlans, ...).where(...).for("update")
    //   2. select().from(workoutLogs).where(...).orderBy(...)  ← ALL linked logs
    //   3. select().from(exerciseSets).where(...).orderBy(...)   ← copy-back
    // plus delete(workoutLogs).where(...), delete(exerciseSets).where(...),
    // insert(exerciseSets).values(...), and update(planDays).set(...).where(...).returning().
    const setupTx = (
      statusLookup: Array<{ status: string }>,
      existingLog: Array<Record<string, unknown>> = [],
      updateReturning: Array<Record<string, unknown>> = [],
      loggedSetsSnapshot: Array<Record<string, unknown>> = [],
    ): MockTx => {
      const mockTx: MockTx = {
        select: vi.fn(),
        delete: vi.fn().mockReturnThis(),
        update: vi.fn().mockReturnThis(),
        deleteWhere: vi.fn().mockResolvedValue(undefined),
        updateSet: vi.fn().mockReturnThis(),
        updateWhere: vi.fn().mockReturnThis(),
        updateReturning: vi.fn().mockResolvedValue(updateReturning),
      };

      mockTx.select = vi.fn()
        // first call: status lookup (with innerJoin + for("update"))
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValueOnce({
            innerJoin: vi.fn().mockReturnValueOnce({
              where: vi.fn().mockReturnValueOnce({
                for: vi.fn().mockResolvedValue(statusLookup),
              }),
            }),
          }),
        })
        // second call: linked-log lookup. Ordered, not limited — the service
        // reads every log pointing at the day so it can unlink the ones it
        // does not fold back in rather than deleting them.
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValueOnce({
            where: vi.fn().mockReturnValueOnce({
              orderBy: vi.fn().mockResolvedValue(existingLog),
            }),
          }),
        })
        // third call (only fires on completed→planned path): logged sets snapshot
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValueOnce({
            where: vi.fn().mockReturnValueOnce({
              orderBy: vi.fn().mockResolvedValue(loggedSetsSnapshot),
            }),
          }),
        });

      mockTx.delete = vi.fn().mockReturnValue({ where: mockTx.deleteWhere });
      // `set` routes through mockTx.updateSet so tests can assert on the exact
      // column payload written to the plan day.
      mockTx.updateSet = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: mockTx.updateReturning }),
      });
      mockTx.update = vi.fn().mockReturnValue({ set: mockTx.updateSet });
      // Insert (used for copy-back of logged sets onto the plan day).
      const insertValues = vi.fn().mockResolvedValue(undefined);
      (mockTx as unknown as { insertValues: ReturnType<typeof vi.fn> }).insertValues = insertValues;
      (mockTx as unknown as { insert: ReturnType<typeof vi.fn> }).insert = vi.fn().mockReturnValue({
        values: insertValues,
      });

      vi.mocked(db.transaction).mockImplementation(async (callback) =>
        callback(mockTx as unknown as Parameters<Parameters<typeof db.transaction>[0]>[0]),
      );

      return mockTx;
    };

    /**
     * The completed → planned arrangement every un-complete test needs:
     * a day currently completed, `logs` pointing at it, and optionally the
     * logged sets to copy back.
     */
    const arrangeUncomplete = (
      logs: Array<Record<string, unknown>>,
      loggedSets: Array<Record<string, unknown>> = [],
    ): MockTx =>
      setupTx(
        [{ status: "completed" }],
        logs,
        [createMockPlanDay({ id: dayId, status: "planned" })],
        loggedSets,
      );

    const uncomplete = () => updatePlanDayStatus(dayId, { status: "planned" }, userId);

    // No plan day, so nothing to have complied with either.
    const UNLINK_PATCH = { planDayId: null, planId: null, ...ADHERENCE_RESET };

    it("preserves workout log edits on the plan day when switching from completed to planned", async () => {
      const returned = createMockPlanDay({ id: dayId, status: "planned", focus: "Edited Focus" });
      const tx = setupTx(
        [{ status: "completed" }],
        [{ id: "log-id", focus: "Edited Focus", mainWorkout: "Edited Main Workout", accessory: "Edited Accessory", notes: "Edited Notes" }],
        [returned],
      );

      const result = await updatePlanDayStatus(dayId, { status: "planned" }, userId);

      expect(tx.deleteWhere).toHaveBeenCalled(); // workout log deleted
      expect(tx.updateReturning).toHaveBeenCalled(); // plan day updated
      expect(result).toEqual(returned);
    });

    it("unlinks the other logs on the day instead of deleting them", async () => {
      // Nothing stops two logs pointing at one plan day, and the day only
      // folds one back in. The rest must survive as standalone workouts —
      // deleting them cost the athlete their sets, RPE and device activity
      // ids with no confirmation and no way to see it coming.
      const tx = arrangeUncomplete([
        { id: "log-newest", focus: "Newest", mainWorkout: "M", accessory: null, notes: null },
        { id: "log-older", focus: "Older", mainWorkout: "M2", accessory: null, notes: null },
      ]);

      await uncomplete();

      expect(tx.updateSet).toHaveBeenCalledWith(UNLINK_PATCH);
    });

    it("does not run the unlink update when only one log is linked", async () => {
      const tx = arrangeUncomplete([
        { id: "log-only", focus: "F", mainWorkout: "M", accessory: null, notes: null },
      ]);

      await uncomplete();

      expect(tx.updateSet).not.toHaveBeenCalledWith(UNLINK_PATCH);
    });

    it("releases a linked Strava recording as its own row instead of deleting it with the log", async () => {
      // The log the sync built for this day carries the recording. Reopening
      // still deletes the log (its content is folded back onto the day), but
      // the recording is a measurement the athlete cannot type back in.
      const linked = {
        id: "log-id",
        focus: "Easy run",
        mainWorkout: "6 km easy",
        accessory: null,
        notes: "Keep it conversational\nStrava: Morning Run",
        stravaActivityId: "9001",
        deviceLinkSource: "auto",
      };
      vi.mocked(stripStravaActivityLabel).mockReturnValue("Keep it conversational");
      vi.mocked(storage.users.getUser).mockResolvedValue({ distanceUnit: "mi" } as never);
      const tx = arrangeUncomplete([linked]);

      await uncomplete();

      // No marker, so no recording set was left out of the fold, and no note goes with it.
      expect(releaseStravaActivityInTx).toHaveBeenCalledWith(tx, linked, userId, "mi", null, null);
      // Only once the log holding the same activity id is gone: the partial
      // unique index on (user_id, strava_activity_id) refuses the row before.
      const lastDelete = Math.max(...tx.deleteWhere.mock.invocationCallOrder);
      expect(vi.mocked(releaseStravaActivityInTx).mock.invocationCallOrder[0]).toBeGreaterThan(lastDelete);
      // The "Strava: <name>" line leaves with the recording; the rest stays.
      expect(stripStravaActivityLabel).toHaveBeenCalledWith(linked.notes, linked);
      expect(tx.updateSet).toHaveBeenCalledWith(
        expect.objectContaining({ status: "planned", notes: "Keep it conversational" }),
      );
    });

    it("leaves the device-link service alone when the folded log carries no recording", async () => {
      const tx = arrangeUncomplete([
        { id: "log-plain", focus: "F", mainWorkout: "M", accessory: null, notes: "Felt good", stravaActivityId: null },
      ]);

      await uncomplete();

      expect(releaseStravaActivityInTx).not.toHaveBeenCalled();
      expect(stripStravaActivityLabel).not.toHaveBeenCalled();
      expect(storage.users.getUser).not.toHaveBeenCalled();
      expect(tx.updateSet).toHaveBeenCalledWith(expect.objectContaining({ notes: "Felt good" }));
    });

    it("carries the unit stamps and prescription snapshot onto the copied-back sets", async () => {
      // The old explicit field list dropped weightUnit/distanceUnit, so
      // re-completing re-read stored numbers against the athlete's CURRENT
      // preference — the exact misread the L4 stamp exists to prevent.
      const stampedSet = {
        id: "set-1",
        workoutLogId: "log-id",
        planDayId: null,
        version: 4,
        exerciseName: "Back Squat",
        setNumber: 1,
        reps: 5,
        weight: 100,
        weightUnit: "kg",
        distanceUnit: "m",
        plannedReps: 5,
        plannedWeight: 95,
        blockId: "b1",
        stepNumber: 1,
        sortOrder: 0,
      };
      const tx = arrangeUncomplete(
        [{ id: "log-id", focus: "F", mainWorkout: "M", accessory: null, notes: null }],
        [stampedSet],
      );

      await uncomplete();

      const rows = (tx as unknown as { insertValues: ReturnType<typeof vi.fn> }).insertValues.mock
        .calls[0]?.[0] as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      const { id: _id, version: _version, workoutLogId: _owner, ...carried } = stampedSet;
      expect(rows[0]).toMatchObject({ ...carried, planDayId: dayId, workoutLogId: null });
      // Identity and lock columns belong to the row we replaced, not the copy.
      expect(rows[0]).not.toHaveProperty("id");
      expect(rows[0]).not.toHaveProperty("version");
    });

    it("updates the plan day without touching logs when transitioning between non-completed states", async () => {
      const returned = createMockPlanDay({ id: dayId, status: "planned" });
      const tx = setupTx([{ status: "missed" }], [], [returned]);

      await updatePlanDayStatus(dayId, { status: "planned" }, userId);

      expect(tx.deleteWhere).not.toHaveBeenCalled();
      expect(tx.updateReturning).toHaveBeenCalled();
    });

    it("does not touch workout logs when switching to completed", async () => {
      const returned = createMockPlanDay({ id: dayId, status: "completed" });
      const tx = setupTx([{ status: "planned" }], [], [returned]);

      await updatePlanDayStatus(dayId, { status: "completed" }, userId);

      expect(tx.deleteWhere).not.toHaveBeenCalled();
      expect(tx.updateReturning).toHaveBeenCalled();
    });

    it("rejects an invalid transition (skipped → missed)", async () => {
      const tx = setupTx([{ status: "skipped" }]);

      await expect(
        updatePlanDayStatus(dayId, { status: "missed" }, userId),
      ).rejects.toThrow(/Invalid plan-day status transition/);

      expect(tx.updateReturning).not.toHaveBeenCalled();
    });

    it("allows idempotent same-state transitions without touching workout logs", async () => {
      // R8: even when from === status === 'planned', cleanup must not fire.
      const returned = createMockPlanDay({ id: dayId, status: "planned" });
      const tx = setupTx([{ status: "planned" }], [{ id: "stray-log" }], [returned]);

      await updatePlanDayStatus(dayId, { status: "planned" }, userId);

      expect(tx.deleteWhere).not.toHaveBeenCalled();
      expect(tx.updateReturning).toHaveBeenCalled();
    });

    it("throws NOT_FOUND when plan day doesn't exist", async () => {
      setupTx([]); // empty status lookup

      await expect(
        updatePlanDayStatus(dayId, { status: "completed" }, userId),
      ).rejects.toThrow(/Plan day not found/);
    });

    it("files a day moved with its status under the new date's week and weekday, and records the move", async () => {
      const returned = createMockPlanDay({ id: dayId, status: "planned", scheduledDate: "2026-10-05" });
      const tx = setupTx([{ status: "missed", planId: "plan-1", scheduledDate: "2026-10-01" } as never], [], [returned]);
      planSlotForMoveMock.mockResolvedValueOnce({ weekNumber: 6, dayName: "Monday" });

      await updatePlanDayStatus(dayId, { status: "planned", scheduledDate: "2026-10-05" }, userId);

      expect(planSlotForMoveMock).toHaveBeenCalledWith(tx, "plan-1", "2026-10-05");
      expect(tx.updateSet).toHaveBeenCalledWith(
        expect.objectContaining({ status: "planned", scheduledDate: "2026-10-05", weekNumber: 6, dayName: "Monday" }),
      );
      expect(recordPlanDayMoveMock).toHaveBeenCalledWith(userId, { planDayId: dayId, fromDate: "2026-10-01", toDate: "2026-10-05", kind: "moved" });
    });

    it("stores the skip reason alongside the skipped status, recording no move", async () => {
      const returned = createMockPlanDay({ id: dayId, status: "skipped" });
      const tx = setupTx([{ status: "planned" }], [], [returned]);

      await updatePlanDayStatus(dayId, { status: "skipped", skipReason: "injured" }, userId);

      expect(tx.updateSet).toHaveBeenCalledWith(
        expect.objectContaining({ status: "skipped", skipReason: "injured" }),
      );
      expect(recordPlanDayMoveMock).not.toHaveBeenCalled();
    });

    it("leaves an existing reason alone when a skip arrives without one", async () => {
      const returned = createMockPlanDay({ id: dayId, status: "skipped" });
      const tx = setupTx([{ status: "planned" }], [], [returned]);

      await updatePlanDayStatus(dayId, { status: "skipped" }, userId);

      // Absent, not null — an unanswered dialog must not wipe a reason the
      // athlete gave on a previous skip.
      expect(tx.updateSet.mock.calls[0][0]).not.toHaveProperty("skipReason");
    });

    it("clears the reason when the day transitions away from skipped", async () => {
      const returned = createMockPlanDay({ id: dayId, status: "completed" });
      const tx = setupTx([{ status: "skipped" }], [], [returned]);

      await updatePlanDayStatus(dayId, { status: "completed" }, userId);

      // The reason belonged to a decision that has now been reversed.
      expect(tx.updateSet).toHaveBeenCalledWith(
        expect.objectContaining({ status: "completed", skipReason: null }),
      );
    });

    it("clears a let-go when the missed day is logged after all", async () => {
      const returned = createMockPlanDay({ id: dayId, status: "completed" });
      const tx = setupTx([{ status: "missed", recovery: "let_go" } as never], [], [returned]);

      await updatePlanDayStatus(dayId, { status: "completed" }, userId);

      expect(tx.updateSet).toHaveBeenCalledWith(
        expect.objectContaining({ status: "completed", recovery: null }),
      );
    });

    it("keeps a fold's provenance when the moved session is logged", async () => {
      const returned = createMockPlanDay({ id: dayId, status: "completed" });
      const tx = setupTx([{ status: "planned", recovery: "folded" } as never], [], [returned]);

      await updatePlanDayStatus(dayId, { status: "completed" }, userId);

      expect(tx.updateSet.mock.calls[0][0]).not.toHaveProperty("recovery");
    });

    it("skips transition check when only scheduledDate changes", async () => {
      vi.mocked(storage.plans.updatePlanDay).mockResolvedValue(
        createMockPlanDay({ id: dayId }),
      );

      await updatePlanDayStatus(dayId, { scheduledDate: "2026-05-01" }, userId);

      expect(db.transaction).not.toHaveBeenCalled();
      expect(storage.plans.updatePlanDay).toHaveBeenCalledWith(
        dayId,
        { scheduledDate: "2026-05-01" },
        userId,
      );
    });
  });
});

describe("planService — moving a missed session", () => {
  const dayId = "test-day-id";
  const userId = "test-user-id";

  /** The fold re-reads the day under a row lock; this is what that read finds. */
  function lockedRow(row: { status: string; scheduledDate: string }) {
    const tx = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue([row]) }),
        }),
      }),
    };
    transactionMock.mockImplementation(async (callback) =>
      callback(tx as unknown as Parameters<Parameters<typeof db.transaction>[0]>[0]),
    );
    return tx;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // Thursday 24 September 2026, midday UTC.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-24T12:00:00Z"));
    getUserMock.mockResolvedValue({ userTimezone: "UTC" } as never);
    updatePlanDayMock.mockResolvedValue(createMockPlanDay({ id: dayId }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("folds it: moved to today or later it is planned again, remembering the day it was missed", async () => {
    getPlanDayMock.mockResolvedValue(
      createMockPlanDay({ id: dayId, status: "missed", scheduledDate: "2026-09-22", recovery: "let_go" }),
    );
    const tx = lockedRow({ status: "missed", scheduledDate: "2026-09-22" });

    await updatePlanDayWithCleanup(dayId, { scheduledDate: "2026-09-25" }, userId);

    expect(updatePlanDayMock).toHaveBeenCalledWith(
      dayId,
      {
        scheduledDate: "2026-09-25",
        status: "planned",
        recovery: "folded",
        missedOn: "2026-09-22",
        // Recorded like any fold, so the card's undo can put it back — as let go.
        recoveryUndo: expect.objectContaining({ scheduledDate: "2026-09-22", status: "missed", recovery: "let_go" }),
      },
      userId,
      tx,
    );
  });

  it("still moves, but doesn't fold, a day completed while the move was on its way", async () => {
    getPlanDayMock.mockResolvedValue(
      createMockPlanDay({ id: dayId, status: "missed", scheduledDate: "2026-09-22" }),
    );
    // A sync linked a workout between the read and the write.
    const tx = lockedRow({ status: "completed", scheduledDate: "2026-09-22" });

    await updatePlanDayWithCleanup(dayId, { scheduledDate: "2026-09-25" }, userId);

    expect(updatePlanDayMock).toHaveBeenCalledWith(dayId, { scheduledDate: "2026-09-25" }, userId, tx);
  });

  it("counts a past day the nightly sweep has not reached yet", async () => {
    getPlanDayMock.mockResolvedValue(
      createMockPlanDay({ id: dayId, status: "planned", scheduledDate: "2026-09-23" }),
    );
    const tx = lockedRow({ status: "planned", scheduledDate: "2026-09-23" });

    await updatePlanDayStatus(dayId, { scheduledDate: "2026-09-24" }, userId);

    expect(updatePlanDayMock).toHaveBeenCalledWith(
      dayId,
      {
        scheduledDate: "2026-09-24",
        status: "planned",
        recovery: "folded",
        missedOn: "2026-09-23",
        recoveryUndo: expect.objectContaining({ scheduledDate: "2026-09-23", status: "planned" }),
      },
      userId,
      tx,
    );
  });

  it("leaves the status alone when it moves to another past day, or was never missed", async () => {
    getPlanDayMock.mockResolvedValueOnce(
      createMockPlanDay({ id: dayId, status: "missed", scheduledDate: "2026-09-22" }),
    );
    await updatePlanDayWithCleanup(dayId, { scheduledDate: "2026-09-21" }, userId);
    expect(updatePlanDayMock).toHaveBeenLastCalledWith(dayId, { scheduledDate: "2026-09-21" }, userId);

    getPlanDayMock.mockResolvedValueOnce(
      createMockPlanDay({ id: dayId, status: "planned", scheduledDate: "2026-09-26" }),
    );
    await updatePlanDayWithCleanup(dayId, { scheduledDate: "2026-09-28" }, userId);
    expect(updatePlanDayMock).toHaveBeenLastCalledWith(dayId, { scheduledDate: "2026-09-28" }, userId);
  });

  it("records the move for the coach: a fold as rescheduled after the miss, any other move as the athlete's", async () => {
    getPlanDayMock.mockResolvedValueOnce(
      createMockPlanDay({ id: dayId, status: "missed", scheduledDate: "2026-09-22" }),
    );
    lockedRow({ status: "missed", scheduledDate: "2026-09-22" });
    updatePlanDayMock.mockResolvedValueOnce(
      createMockPlanDay({ id: dayId, scheduledDate: "2026-09-25", recovery: "folded" }),
    );

    await updatePlanDayWithCleanup(dayId, { scheduledDate: "2026-09-25" }, userId);

    expect(recordPlanDayMoveMock).toHaveBeenLastCalledWith(userId, {
      planDayId: dayId,
      fromDate: "2026-09-22",
      toDate: "2026-09-25",
      kind: "folded",
    });

    getPlanDayMock.mockResolvedValueOnce(
      createMockPlanDay({ id: dayId, status: "planned", scheduledDate: "2026-09-26" }),
    );
    updatePlanDayMock.mockResolvedValueOnce(createMockPlanDay({ id: dayId, scheduledDate: "2026-09-28" }));

    await updatePlanDayStatus(dayId, { scheduledDate: "2026-09-28" }, userId);

    expect(recordPlanDayMoveMock).toHaveBeenLastCalledWith(userId, {
      planDayId: dayId,
      fromDate: "2026-09-26",
      toDate: "2026-09-28",
      kind: "moved",
    });
  });

  it("records nothing when the update names no date, or the day is gone", async () => {
    await updatePlanDayWithCleanup(dayId, { focus: "Hill Repeats" }, userId);

    getPlanDayMock.mockResolvedValueOnce(
      createMockPlanDay({ id: dayId, status: "planned", scheduledDate: "2026-09-26" }),
    );
    updatePlanDayMock.mockResolvedValueOnce(NO_ROW);
    await updatePlanDayWithCleanup(dayId, { scheduledDate: "2026-09-28" }, userId);

    expect(recordPlanDayMoveMock).not.toHaveBeenCalled();
  });
});

describe("updatePlanDayStatus — coach pass after a skip", () => {
  const dayId = "test-day-id";
  const userId = "test-user-id";

  /** The two statements a status change runs: the locked read of the day, then the write. */
  function statusChange(from: string, written: ReturnType<typeof createMockPlanDay>) {
    const tx = {
      select: vi.fn().mockReturnValue({
        from: () => ({
          innerJoin: () => ({
            where: () => ({ for: vi.fn().mockResolvedValue([{ status: from }]) }),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: () => ({ where: () => ({ returning: vi.fn().mockResolvedValue([written]) }) }),
      }),
    };
    transactionMock.mockImplementation(async (callback) =>
      callback(tx as unknown as Parameters<Parameters<typeof db.transaction>[0]>[0]),
    );
  }

  async function coachTriggers(): Promise<unknown[]> {
    const { queue } = await import("../queue");
    return vi
      .mocked(queue.sendDebounced)
      .mock.calls.map(([, data]) => (data as { trigger?: string }).trigger);
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // A session the plan leans on stopped counting: the coach goes back over the
  // plan, so the sessions after it build from that step, not past it. No log
  // is on its way after any of these, so whatever the trigger is called, a
  // pass the queue refuses leaves the plan for the hourly tick to retry.
  it.each([
    ["a skip", { status: "skipped" }, "plan-day-skipped"],
    ["a day marked missed", { status: "missed" }, "plan-day-missed"],
    ["a skip that also moves the day", { status: "skipped", scheduledDate: "2026-02-01" }, "plan-day-rescheduled"],
  ] as const)("retries a pass the queue refuses for %s", async (_what, change, trigger) => {
    const { queue } = await import("../queue");
    vi.mocked(queue.sendDebounced).mockRejectedValueOnce(new Error("queue unavailable"));
    statusChange("planned", createMockPlanDay({ id: dayId, planId: "plan-9", status: change.status }));

    await updatePlanDayStatus(dayId, change, userId);

    expect(await coachTriggers()).toEqual([trigger]);
    const kept = storage.plans.keepAwaitingCoachAfterMiss;
    await vi.waitFor(() => expect(kept).toHaveBeenCalledWith(["plan-9"]));
  });

  it("sends it again when the skip is taken back", async () => {
    statusChange("skipped", createMockPlanDay({ id: dayId, status: "planned" }));

    await updatePlanDayStatus(dayId, { status: "planned" }, userId);

    expect(await coachTriggers()).toEqual(["plan-day-skipped"]);
  });

  it("does not for an optional session, a rest day, or a skip that was already one", async () => {
    statusChange("planned", createMockPlanDay({ id: dayId, status: "skipped", priority: "optional" }));
    await updatePlanDayStatus(dayId, { status: "skipped" }, userId);

    statusChange(
      "planned",
      createMockPlanDay({ id: dayId, status: "skipped", focus: "Rest", mainWorkout: "Rest day" }),
    );
    await updatePlanDayStatus(dayId, { status: "skipped" }, userId);

    // Only the reason changed: the session was not counting before either.
    statusChange("skipped", createMockPlanDay({ id: dayId, status: "skipped" }));
    await updatePlanDayStatus(dayId, { status: "skipped", skipReason: "ill" }, userId);

    expect(await coachTriggers()).toEqual([]);
  });
});

describe("updatePlanDayRecordingMove", () => {
  const dayId = "test-day-id";
  const userId = "test-user-id";

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("writes the update as it is and records a new date as the athlete's move", async () => {
    getPlanDayMock.mockResolvedValueOnce(createMockPlanDay({ id: dayId, scheduledDate: "2026-10-05" }));
    updatePlanDayMock.mockResolvedValueOnce(createMockPlanDay({ id: dayId, scheduledDate: "2026-10-04" }));

    await updatePlanDayRecordingMove(dayId, { scheduledDate: "2026-10-04" }, userId);

    expect(updatePlanDayMock).toHaveBeenCalledWith(dayId, { scheduledDate: "2026-10-04" }, userId);
    expect(recordPlanDayMoveMock).toHaveBeenCalledWith(userId, {
      planDayId: dayId,
      fromDate: "2026-10-05",
      toDate: "2026-10-04",
      kind: "moved",
    });
  });

  it("reads nothing first and records nothing when the update names no date", async () => {
    updatePlanDayMock.mockResolvedValueOnce(createMockPlanDay({ id: dayId, focus: "Easy Run" }));

    await updatePlanDayRecordingMove(dayId, { focus: "Easy Run" }, userId);

    expect(getPlanDayMock).not.toHaveBeenCalled();
    expect(recordPlanDayMoveMock).not.toHaveBeenCalled();
  });
});

// C34 (CODEBASE_ANALYSIS_2026-10-03): "-40" used to be kept, putting week 1
// forty-one weeks after the chosen start, and "0" quietly became week 1.
describe("importPlanFromCSV week numbers below 1", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { label: "a negative week", week: "-40" },
    { label: "week zero", week: "0" },
  ])("rejects $label with a row error before touching the database", async ({ week }) => {
    vi.mocked(csvParse.parse).mockReturnValue([
      { Week: "1", Day: "Monday", Focus: "F", "Main Workout": "W" },
      { Week: week, Day: "Tuesday", Focus: "F", "Main Workout": "W" },
    ]);

    await expect(importPlanFromCSV("x", "u1")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      status: 400,
      message: `CSV contains 1 row(s) with a Week below 1 (e.g., ${week}). Weeks start at 1.`,
    });
    expect(storage.plans.createTrainingPlan).not.toHaveBeenCalled();
    expect(storage.plans.createPlanDays).not.toHaveBeenCalled();
  });
});
