import type { ParsedExercise, StructureBlockInput } from "@shared/schema";
import { describe, expect, it } from "vitest";

import { type OpenPlannedSession, plannedSessionFor, type UnplannedLog } from "./unplannedLogMatch";

function day(
  focus: string,
  mainWorkout: string,
  exercises: OpenPlannedSession["exercises"] = [],
): OpenPlannedSession {
  return { id: focus, focus, mainWorkout, accessory: null, exercises };
}

function exercise(exerciseName: string, category: string, customLabel?: string): ParsedExercise {
  return { exerciseName, category, customLabel, sets: [] };
}

const BENCH: UnplannedLog = {
  focus: "Bench",
  mainWorkout: "Bench Press: 5x5, 80kg",
  exercises: [exercise("bench_press", "strength")],
};
const RUN: UnplannedLog = {
  focus: "Morning run",
  mainWorkout: "Easy Run: 8000 m",
  exercises: [exercise("easy_run", "running")],
};
const UNTITLED: UnplannedLog = { focus: "Workout", mainWorkout: "Felt good" };

const THRESHOLD_DAY = day("Threshold", "3 x 10 min at threshold");
const EASY_DAY = day("Easy run", "8 km easy");
const SQUAT_DAY = day("Strength", "5x5 back squat", [
  { exerciseName: "back_squat", category: "strength" },
]);
const REST_DAY = day("Rest", "Rest day");

describe("plannedSessionFor", () => {
  it.each<{ name: string; log: UnplannedLog; planned: OpenPlannedSession }>([
    { name: "a rest day", log: BENCH, planned: REST_DAY },
    { name: "active recovery", log: RUN, planned: day("Active recovery", "30 min easy walk") },
    { name: "a threshold run, for a bench session", log: BENCH, planned: THRESHOLD_DAY },
    { name: "a squat day, for a run", log: RUN, planned: SQUAT_DAY },
    {
      name: "a mobility day, for a bench session",
      log: BENCH,
      planned: day("Mobility", "20 min flow"),
    },
    {
      name: "a squat day, for an AMRAP typed in the structure editor",
      log: {
        focus: "Workout",
        mainWorkout: "",
        structureBlocks: [
          { formatType: "amrap", steps: [{ exerciseName: "burpees", category: "conditioning" }] },
        ] as unknown as StructureBlockInput[],
      },
      planned: SQUAT_DAY,
    },
    {
      // A jog warms up for anything.
      name: "a threshold run that shares only a warm-up jog with the lifting",
      log: {
        ...BENCH,
        exercises: [exercise("easy_run", "running"), exercise("bench_press", "strength")],
      },
      planned: day("Threshold", "3 x 10 min", [{ exerciseName: "easy_run", category: "running" }]),
    },
  ])("does not take $name", ({ log, planned }) => {
    expect(plannedSessionFor(log, [planned])).toBeUndefined();
  });

  it.each<{ name: string; log: UnplannedLog; planned: OpenPlannedSession }>([
    { name: "another kind of run", log: RUN, planned: THRESHOLD_DAY },
    { name: "a strength day with other lifts", log: BENCH, planned: SQUAT_DAY },
    {
      name: "a day whose title is both",
      log: BENCH,
      planned: day("Run + lift", "5 km easy, then bench 3x8"),
    },
    {
      name: "a day that shares an exercise, whatever each is called",
      log: {
        focus: "Engine",
        mainWorkout: "EMOM",
        exercises: [exercise("custom", "strength", "Zercher Squat")],
      },
      planned: day("Strength", "Heavy day", [
        { exerciseName: "custom", customLabel: "zercher squat ", category: "strength" },
      ]),
    },
    {
      name: "a day only its exercises describe",
      log: BENCH,
      planned: day("Session A", "See below", [{ exerciseName: "deadlift", category: "strength" }]),
    },
    {
      name: "the race",
      log: { focus: "HYROX London", mainWorkout: "1:21:40" },
      planned: day("Race Day", "HYROX race day. Execute your pacing."),
    },
  ])("takes $name", ({ log, planned }) => {
    expect(plannedSessionFor(log, [planned])).toBe(planned);
  });

  it("gives a workout that doesn't say what it was the only session there is", () => {
    expect(plannedSessionFor(UNTITLED, [REST_DAY, SQUAT_DAY])).toBe(SQUAT_DAY);
    expect(plannedSessionFor(UNTITLED, [REST_DAY])).toBeUndefined();
  });

  it("does not guess between two sessions", () => {
    expect(plannedSessionFor(UNTITLED, [EASY_DAY, SQUAT_DAY])).toBeUndefined();
  });

  it("picks the session it reads as over one that doesn't say", () => {
    expect(plannedSessionFor(RUN, [day("Session B", "As agreed"), EASY_DAY])).toBe(EASY_DAY);
  });

  describe("with several sessions of the same kind", () => {
    const UPPER_DAY = day("Upper body", "Push and pull", [
      { exerciseName: "bench_press", category: "strength" },
    ]);
    const HARD_RUN: UnplannedLog = {
      focus: "Threshold run",
      mainWorkout: "10 min easy run, 3 x 10",
    };

    it.each<{
      name: string;
      log: UnplannedLog;
      planned: OpenPlannedSession;
      others: OpenPlannedSession[];
    }>([
      {
        name: "its title",
        log: { focus: "easy run", mainWorkout: "Then some threshold" },
        planned: EASY_DAY,
        others: [THRESHOLD_DAY, day("Run", "5 km")],
      },
      { name: "a title within its own", log: HARD_RUN, planned: THRESHOLD_DAY, others: [EASY_DAY] },
      { name: "a title within its text", log: RUN, planned: EASY_DAY, others: [THRESHOLD_DAY] },
      { name: "an exercise", log: BENCH, planned: UPPER_DAY, others: [SQUAT_DAY] },
    ])("takes the one that shares $name", ({ log, planned, others }) => {
      expect(plannedSessionFor(log, [planned, ...others])).toBe(planned);
      expect(plannedSessionFor(log, [...others, planned])).toBe(planned);
    });

    it("takes none when nothing tells them apart", () => {
      const log = { focus: "Evening run", mainWorkout: "10 km" };
      expect(plannedSessionFor(log, [EASY_DAY, THRESHOLD_DAY])).toBeUndefined();
      expect(plannedSessionFor(log, [EASY_DAY, SQUAT_DAY])).toBe(EASY_DAY);
    });
  });

  it("finds nothing on a day without sessions", () => {
    expect(plannedSessionFor(RUN, [])).toBeUndefined();
  });
});
