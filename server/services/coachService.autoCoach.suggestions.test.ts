import "./coachService.testSetup";

import { describe, expect, it, vi } from "vitest";

import {
  generateReviewNotes,
  generateWorkoutSuggestions,
  parseExercisesFromText,
  type TrainingContext,
} from "../gemini/index";
import { storage } from "../storage";
import { buildTrainingContext } from "./ai";
import { triggerAutoCoach } from "./coachService";
import { dbMockState } from "./coachService.dbMockState";
import {
  makeSuggestion,
  makeTimelineEntry,
  mockBaseAutoCoachDeps,
} from "./coachService.testFixtures";
import { retrieveRelevantChunks } from "./ragService";

const HILL_REPEATS_WORKOUT = "Hill repeats 8x60 seconds";
const HILL_REPEAT_SET = {
  exerciseName: "hill_repeats",
  category: "running",
  setNumber: 1,
  time: 40,
  sortOrder: 0,
};

function expectPlanDayUpdate(planDayId: string, update: Record<string, unknown>) {
  expect(storage.plans.updatePlanDay).toHaveBeenCalledWith(
    planDayId,
    expect.objectContaining(update),
    "user-1",
    expect.anything(),
  );
}

function hillRepeatTimelineEntry() {
  return makeTimelineEntry({
    focus: "Run",
    mainWorkout: HILL_REPEATS_WORKOUT,
    exerciseDetails: [HILL_REPEAT_SET],
  });
}

function loadGovernorTrainingContext(): TrainingContext {
  return {
    totalWorkouts: 10,
    completedWorkouts: 10,
    plannedWorkouts: 1,
    missedWorkouts: 0,
    skippedWorkouts: 0,
    completionRate: 100,
    currentStreak: 4,
    recentWorkouts: [],
    upcomingWorkouts: [
      {
        planDayId: "day-1",
        date: "2026-01-16",
        focus: "Run",
        mainWorkout: HILL_REPEATS_WORKOUT,
        exerciseDetails: [HILL_REPEAT_SET],
      },
    ],
    exerciseBreakdown: {},
    coachingInsights: {
      rpeTrend: "stable",
      fatigueFlag: false,
      undertrainingFlag: false,
      stationGaps: [],
      progressionFlags: [],
      loadGovernor: {
        currentUtss: 100,
        acuteAvg: 70,
        chronicAvg: 65,
        acwr: 1.08,
        zone: "sweet_spot",
        tsb: -5,
        monotony: 1.2,
        strain: 600,
        monotonyZone: "ok",
        hrTss: null,
        hrZone: null,
        tss: null,
        hrZones: [],
        estimatedLthr: 0,
        powerTssEstimated: true,
        flaggedVectors: ["posterior_chain"],
        activeRestrictions: [
          {
            id: "posterior_chain_velocity_lock",
            label: "Posterior chain velocity lock",
            severity: "danger",
            expiresOn: "2026-01-17",
            vector: "posterior_chain",
            rationale: "Recent posterior-chain load conflicts with speed work.",
          },
        ],
        downshiftRationale: "Recent posterior-chain load conflicts with speed work.",
        trend: [],
      },
    },
  };
}

describe("coachService triggerAutoCoach suggestion application", () => {
  it("applies suggestions and returns adjusted count", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [
      makeTimelineEntry(),
      makeTimelineEntry({
        planDayId: "day-2",
        date: "2026-01-17",
        focus: "Running",
        mainWorkout: "5km easy",
      }),
    ]);
    vi.mocked(storage.plans.getActivePlan).mockResolvedValue({
      id: "plan-1",
      goal: "Sub-90 Hyrox",
    });
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([makeSuggestion()]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });
    expectPlanDayUpdate("day-1", {
      mainWorkout: "4x5 Squats @ 80%",
      aiSource: null,
      aiRationale: "Progressive overload",
      aiNoteUpdatedAt: new Date("2026-01-15T12:00:00Z"),
      aiInputsUsed: expect.objectContaining({ ragUsed: false }),
    });
  });

  it("uses RAG when chunks are available and dimensions match", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext);
    vi.mocked(storage.coaching.hasChunksForUser).mockResolvedValue(true);
    vi.mocked(storage.coaching.getStoredEmbeddingDimension).mockResolvedValue(3072);
    vi.mocked(retrieveRelevantChunks).mockResolvedValue([
      { content: "chunk 1", source: null },
      { content: "chunk 2", source: null },
    ]);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
      makeSuggestion({ targetField: "notes", recommendation: "Focus on form", priority: "low" }),
    ]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });
    expect(retrieveRelevantChunks).toHaveBeenCalled();
    expectPlanDayUpdate("day-1", {
      notes: "Focus on form",
      aiSource: "rag",
      aiRationale: "Progressive overload",
      aiInputsUsed: expect.objectContaining({ ragUsed: true }),
    });
  });

  it("falls back to legacy when RAG dimension mismatch occurs", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [
      makeTimelineEntry({ focus: "Running", mainWorkout: "5km" }),
    ]);
    vi.mocked(storage.coaching.hasChunksForUser).mockResolvedValue(true);
    vi.mocked(storage.coaching.getStoredEmbeddingDimension).mockResolvedValue(1536);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([]);

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 0 });
    expect(retrieveRelevantChunks).not.toHaveBeenCalled();
  });

  it("handles append action by prefixing with [AI Coach]", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [
      makeTimelineEntry({ accessory: "Leg Press" }),
    ]);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
      makeSuggestion({
        targetField: "accessory",
        action: "append",
        recommendation: "Add 3x10 calf raises",
      }),
    ]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });
    expectPlanDayUpdate("day-1", {
      accessory: "Leg Press\n[AI Coach] Add 3x10 calf raises",
      aiSource: null,
      aiRationale: "Progressive overload",
    });
  });

  it("appends to the day's existing notes instead of replacing them", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [
      makeTimelineEntry({ notes: "Knee felt tight last week" }),
    ]);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
      makeSuggestion({
        targetField: "notes",
        action: "append",
        recommendation: "Keep the squat depth shallow",
      }),
    ]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });
    expectPlanDayUpdate("day-1", {
      notes: "Knee felt tight last week\n[AI Coach] Keep the squat depth shallow",
    });
  });

  it("does not stack a notes cue the day already carries", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [
      makeTimelineEntry({
        notes: "Knee felt tight\n[AI Coach] Keep the squat depth shallow\n[AI Coach] Keep the squat depth shallow",
      }),
    ]);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
      makeSuggestion({
        targetField: "notes",
        action: "append",
        recommendation: "Keep the squat depth shallow",
      }),
    ]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    await triggerAutoCoach("user-1");
    expectPlanDayUpdate("day-1", {
      notes: "Knee felt tight\n[AI Coach] Keep the squat depth shallow",
    });
  });

  it("does not re-append an accessory line the day already carries", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [
      makeTimelineEntry({ accessory: "Leg Press\n[AI Coach] Add 3x10 calf raises" }),
    ]);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
      makeSuggestion({
        targetField: "accessory",
        action: "append",
        recommendation: "Add 3x10 calf raises",
      }),
    ]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    await triggerAutoCoach("user-1");
    expectPlanDayUpdate("day-1", {
      accessory: "Leg Press\n[AI Coach] Add 3x10 calf raises",
    });
  });

  // AI30 (CODEBASE_ANALYSIS_2026-10-03): the card of a table-backed day shows
  // its rows, so a text write there changed nothing the athlete sees while the
  // coach note claimed it had. The day is reviewed instead.
  describe("a table-backed day whose suggestion yields no exercise rows", () => {
    const deadliftDay = () =>
      makeTimelineEntry({
        exerciseDetails: [
          {
            exerciseName: "deadlift",
            category: "strength",
            setNumber: 1,
            reps: 3,
            weight: 140,
            sortOrder: 0,
          },
        ],
      });

    function expectReviewedNotRewritten() {
      expect(dbMockState.deleteWhere).not.toHaveBeenCalled();
      expect(dbMockState.insertValues).not.toHaveBeenCalled();
      const writes = vi.mocked(storage.plans.updatePlanDay).mock.calls;
      expect(writes).toHaveLength(1);
      expect(writes[0][1]).toEqual(
        expect.objectContaining({ aiSource: "review", aiRationale: "Deadlifts still fit this week." }),
      );
      expect(writes[0][1]).not.toHaveProperty("mainWorkout");
      expect(writes[0][1].aiRationale).not.toBe("Dropped to 3 sets");
      // The day goes to the review-note pass as one the coach left alone.
      expect(vi.mocked(generateReviewNotes).mock.calls[0][1]).toEqual([
        expect.objectContaining({ id: "day-1" }),
      ]);
    }

    it("writes no text and no change note when the parse returns no exercises", async () => {
      mockBaseAutoCoachDeps(storage, buildTrainingContext, [deadliftDay()]);
      vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
        makeSuggestion({ recommendation: "Keep this lighter today", rationale: "Dropped to 3 sets" }),
      ]);
      vi.mocked(parseExercisesFromText).mockResolvedValue([]);
      vi.mocked(generateReviewNotes).mockResolvedValueOnce([
        { workoutId: "day-1", note: "Deadlifts still fit this week." },
      ]);
      vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

      expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 0 });
      expectReviewedNotRewritten();
    });

    it("writes no text and no change note when the parse fails", async () => {
      mockBaseAutoCoachDeps(storage, buildTrainingContext, [deadliftDay()]);
      vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
        makeSuggestion({ recommendation: "Keep this lighter today", rationale: "Dropped to 3 sets" }),
      ]);
      vi.mocked(parseExercisesFromText).mockRejectedValueOnce(new Error("parser unavailable"));
      vi.mocked(generateReviewNotes).mockResolvedValueOnce([
        { workoutId: "day-1", note: "Deadlifts still fit this week." },
      ]);
      vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

      expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 0 });
      expectReviewedNotRewritten();
    });
  });

  it("still writes a suggestion as text on a day with no exercise table", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
      makeSuggestion({ recommendation: "Keep this lighter today" }),
    ]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });
    expect(parseExercisesFromText).not.toHaveBeenCalled();
    expectPlanDayUpdate("day-1", {
      mainWorkout: "Keep this lighter today",
      aiRationale: "Progressive overload",
    });
  });

  describe("the record of a free-text session the coach rewrote", () => {
    const TEMPO = { focus: "Tempo Run", mainWorkout: "40 min tempo", accessory: "Calf raises 3x15", notes: "Flat route" };
    const record = () => vi.mocked(storage.plans).updatePlanDay.mock.calls[0][1].aiInputsUsed?.replacedPrescription;

    it("keeps what the athlete had planned", async () => {
      mockBaseAutoCoachDeps(storage, buildTrainingContext, [makeTimelineEntry(TEMPO)]);
      vi.mocked(generateWorkoutSuggestions).mockResolvedValue([makeSuggestion({ recommendation: "30 min easy" })]);
      vi.mocked(storage.plans).updatePlanDay.mockResolvedValue({});

      expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });

      expectPlanDayUpdate("day-1", { mainWorkout: "30 min easy" });
      expect(record()).toEqual(TEMPO);
    });

    it("stays the athlete's version when the coach rewrites its own", async () => {
      mockBaseAutoCoachDeps(storage, buildTrainingContext, [
        makeTimelineEntry({ ...TEMPO, mainWorkout: "30 min easy", aiInputsUsed: { replacedPrescription: TEMPO } }),
      ]);
      vi.mocked(generateWorkoutSuggestions).mockResolvedValue([makeSuggestion({ recommendation: "20 min easy" })]);
      vi.mocked(storage.plans).updatePlanDay.mockResolvedValue({});

      await triggerAutoCoach("user-1");

      expect(record()).toEqual(TEMPO);
    });

    it("is not made when the session itself keeps its text", async () => {
      for (const suggestion of [
        makeSuggestion({ targetField: "accessory", action: "replace", recommendation: "Calf raises 2x15" }),
        makeSuggestion({ targetField: "mainWorkout", action: "append", recommendation: "4x100 m strides" }),
      ]) {
        vi.mocked(storage.plans).updatePlanDay.mockReset().mockResolvedValue({});
        mockBaseAutoCoachDeps(storage, buildTrainingContext, [makeTimelineEntry(TEMPO)]);
        vi.mocked(generateWorkoutSuggestions).mockResolvedValue([suggestion]);

        expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });
        expect(record()).toBeUndefined();
      }
    });
  });

  it("keeps notes suggestions as text writes for table-backed workouts", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [
      makeTimelineEntry({
        exerciseDetails: [
          {
            exerciseName: "deadlift",
            category: "strength",
            setNumber: 1,
            reps: 3,
            weight: 140,
            sortOrder: 0,
          },
        ],
      }),
    ]);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
      makeSuggestion({ targetField: "notes", recommendation: "Keep two reps in reserve." }),
    ]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });
    expect(parseExercisesFromText).not.toHaveBeenCalled();
    expect(dbMockState.insertValues).not.toHaveBeenCalled();
    expectPlanDayUpdate("day-1", {
      notes: "Keep two reps in reserve.",
      aiRationale: "Progressive overload",
    });
  });

  it("applies load-governor suggestions through structured rows before provider suggestions", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [
      hillRepeatTimelineEntry(),
    ]);
    vi.mocked(buildTrainingContext).mockResolvedValue(loadGovernorTrainingContext());
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
      makeSuggestion({ recommendation: "Keep the hill repeats hard." }),
    ]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });
    expect(parseExercisesFromText).not.toHaveBeenCalled();
    expect(dbMockState.insertValues).toHaveBeenCalledWith([
      expect.objectContaining({
        planDayId: "day-1",
        exerciseName: "recovery_run",
        category: "running",
      }),
    ]);
    expectPlanDayUpdate("day-1", {
      // Title, main, and accessory/notes are all reconciled to the recovery run
      // so no remnants of the original "Run" session linger.
      focus: "Recovery Run",
      mainWorkout: expect.stringContaining("aerobic run"),
      accessory: null,
      notes: null,
      aiSource: "load_governor",
      aiRationale: expect.stringContaining("posterior-chain"),
      aiInputsUsed: expect.objectContaining({
        loadGovernorAcwrZone: "sweet_spot",
        loadGovernorFlaggedVectors: ["posterior_chain"],
        // The original prescription is kept as an "Originally planned" record.
        replacedPrescription: expect.objectContaining({
          focus: "Run",
          mainWorkout: HILL_REPEATS_WORKOUT,
        }),
      }),
    });
    expect(storage.plans.updatePlanDay).not.toHaveBeenCalledWith(
      "day-1",
      expect.objectContaining({ mainWorkout: "Keep the hill repeats hard." }),
      "user-1",
      expect.anything(),
    );
  });

  // AI29 (CODEBASE_ANALYSIS_2026-10-03): the race date sets a race-derived
  // day's text, so the governor's downshift must not be saved over it.
  it("never downshifts a race-derived day", async () => {
    const base = loadGovernorTrainingContext();
    const context: TrainingContext = {
      ...base,
      upcomingWorkouts: [{ ...base.upcomingWorkouts[0], raceDerived: true }],
    };
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [hillRepeatTimelineEntry()]);
    vi.mocked(buildTrainingContext).mockResolvedValue(context);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 0 });
    expect(dbMockState.deleteWhere).not.toHaveBeenCalled();
    expect(dbMockState.insertValues).not.toHaveBeenCalled();
    expect(storage.plans.updatePlanDay).not.toHaveBeenCalled();
  });

  it("does not rename or re-snapshot when converting an already-converted day", async () => {
    const base = loadGovernorTrainingContext();
    const context: TrainingContext = {
      ...base,
      upcomingWorkouts: [
        {
          ...base.upcomingWorkouts[0],
          focus: "Recovery Run",
          aiInputsUsed: {
            replacedPrescription: { focus: "Run", mainWorkout: "Original hill session" },
          },
        },
      ],
    };
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [hillRepeatTimelineEntry()]);
    vi.mocked(buildTrainingContext).mockResolvedValue(context);
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([]);
    vi.mocked(storage.plans.updatePlanDay).mockResolvedValue({});

    expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });

    const updatePayload = vi.mocked(storage.plans.updatePlanDay).mock.calls[0][1] as Record<
      string,
      unknown
    >;
    // Title already equals the override → no rename.
    expect(updatePayload).not.toHaveProperty("focus");
    // The first conversion's record is preserved, not overwritten with the run.
    expect(updatePayload.aiInputsUsed).toEqual(
      expect.objectContaining({
        replacedPrescription: { focus: "Run", mainWorkout: "Original hill session" },
      }),
    );
    // Free text is still re-reconciled to the recovery run on every apply.
    expect(updatePayload.mainWorkout).toEqual(expect.stringContaining("aerobic run"));
    expect(updatePayload.accessory).toBeNull();
    expect(updatePayload.notes).toBeNull();
  });

  // AI14 (CODEBASE_ANALYSIS_2026-10-03): every pass re-ran the yellow-zone cut
  // on the rows the previous pass had already cut (9 → 6 → 4 → 2 sets).
  describe("repeat passes under an ACWR yellow restriction", () => {
    const squatSet = (setNumber: number, notes: string | null) => ({
      exerciseName: "back_squat",
      category: "strength",
      setNumber,
      reps: 5,
      weight: 100,
      notes,
      sortOrder: setNumber - 1,
    });

    function yellowContext(exerciseDetails: ReturnType<typeof squatSet>[]): TrainingContext {
      const base = loadGovernorTrainingContext();
      const insights = base.coachingInsights;
      const loadGovernor = insights?.loadGovernor;
      if (!insights || !loadGovernor) {
        throw new Error("loadGovernorTrainingContext() returned no load-governor insights");
      }
      return {
        ...base,
        upcomingWorkouts: [
          {
            planDayId: "day-1",
            date: "2026-01-16",
            focus: "Lower Strength",
            mainWorkout: "Back squat 6x5 @ 100kg",
            notes: "Gym closed Friday",
            exerciseDetails,
          },
        ],
        coachingInsights: {
          ...insights,
          loadGovernor: {
            ...loadGovernor,
            acwr: 1.4,
            zone: "yellow",
            flaggedVectors: [],
            activeRestrictions: [
              {
                id: "acwr_yellow_guard",
                label: "ACWR yellow guard",
                severity: "caution",
                expiresOn: "2026-01-17",
                rationale: "Acute load is running ahead of the chronic baseline.",
              },
            ],
          },
        },
      };
    }

    it("cuts the day once and keeps what it replaced as the original", async () => {
      mockBaseAutoCoachDeps(storage, buildTrainingContext, [makeTimelineEntry()]);
      vi.mocked(buildTrainingContext).mockResolvedValue(
        yellowContext([1, 2, 3, 4, 5, 6].map((n) => squatSet(n, null))),
      );
      vi.mocked(generateWorkoutSuggestions).mockResolvedValue([]);
      vi.mocked(storage.plans).updatePlanDay.mockResolvedValue({});

      expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 1 });
      expect(dbMockState.insertValues).toHaveBeenCalledWith(
        [1, 2, 3, 4].map((): unknown => expect.objectContaining({ exerciseName: "back_squat" })),
      );
      expectPlanDayUpdate("day-1", {
        aiSource: "load_governor",
        aiInputsUsed: expect.objectContaining({
          replacedPrescription: expect.objectContaining({
            focus: "Lower Strength",
            mainWorkout: "Back squat 6x5 @ 100kg",
            notes: "Gym closed Friday",
          }) as unknown,
        }),
      });
    });

    it("holds a day it already cut: no second cut, no model rewrite, no review note", async () => {
      mockBaseAutoCoachDeps(storage, buildTrainingContext, [makeTimelineEntry()]);
      vi.mocked(buildTrainingContext).mockResolvedValue(
        yellowContext([1, 2, 3, 4].map((n) => squatSet(n, "Load governor: reduced volume."))),
      );
      vi.mocked(generateWorkoutSuggestions).mockResolvedValue([
        makeSuggestion({ recommendation: "Back squat 6x5 @ 105kg", rationale: "Add volume back" }),
      ]);
      vi.mocked(storage.plans).updatePlanDay.mockResolvedValue({});

      expect(await triggerAutoCoach("user-1")).toEqual({ adjusted: 0 });
      expect(dbMockState.deleteWhere).not.toHaveBeenCalled();
      expect(dbMockState.insertValues).not.toHaveBeenCalled();
      expect(vi.mocked(storage.plans).updatePlanDay.mock.calls).toEqual([]);
      expect(generateReviewNotes).not.toHaveBeenCalled();
    });
  });

  it("does not fall back to text when a load-governor structured write fails", async () => {
    mockBaseAutoCoachDeps(storage, buildTrainingContext, [
      hillRepeatTimelineEntry(),
    ]);
    vi.mocked(buildTrainingContext).mockResolvedValue(loadGovernorTrainingContext());
    vi.mocked(generateWorkoutSuggestions).mockResolvedValue([]);
    dbMockState.insertValues.mockRejectedValueOnce(new Error("structured write failed"));

    await expect(triggerAutoCoach("user-1")).rejects.toThrow("structured write failed");
    expect(parseExercisesFromText).not.toHaveBeenCalled();
    expect(storage.plans.updatePlanDay).not.toHaveBeenCalledWith(
      "day-1",
      expect.objectContaining({ mainWorkout: expect.any(String) }),
      "user-1",
      expect.anything(),
    );
  });
});
