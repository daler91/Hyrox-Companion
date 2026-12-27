import { addDaysToISODate } from "@shared/dateUtils";
import { describe, expect, it } from "vitest";

import {
  buildWorkoutEnginePlan,
  isRaceRehearsalWeek,
  type WorkoutEngineInput,
} from "./enginePlan";
import { describeSession } from "./sessions";

function input(overrides: Partial<WorkoutEngineInput> = {}): WorkoutEngineInput {
  return {
    lens: "hyrox",
    experience: "intermediate",
    primaryLifts: [
      { slot: "squat", exercise: "front_squat", sessions: 2 },
      { slot: "pull", exercise: "bent_over_row", sessions: 0 },
    ],
    goal: "HYROX Open",
    totalWeeks: 8,
    daysPerWeek: 4,
    hasRace: true,
    today: "2026-09-20",
    weightUnit: "kg",
    distanceUnit: "km",
    division: "open",
    gender: "female",
    sets: [
      { exerciseName: "front_squat", workoutLogId: "a", date: "2026-09-08", reps: 5, weight: 60 },
      { exerciseName: "front_squat", workoutLogId: "b", date: "2026-09-15", reps: 5, weight: 62.5 },
    ],
    logs: [
      { id: "r1", date: "2026-09-10", focus: "Run", distanceMeters: 5000, duration: 27 },
      { id: "r2", date: "2026-09-17", focus: "Run", distanceMeters: 8000, duration: 48 },
    ],
    ...overrides,
  };
}

describe("buildWorkoutEnginePlan", () => {
  it("covers every week of the plan", () => {
    const plan = buildWorkoutEnginePlan(input());
    expect(plan.outline).toHaveLength(8);
    expect(plan.weeks).toHaveLength(8);
    expect(plan.runVolume).toHaveLength(8);
    for (const lift of plan.lifts) expect(lift.weeks).toHaveLength(8);
  });

  it("estimates the primary lifts it has history for and fits paces to the runs", () => {
    const plan = buildWorkoutEnginePlan(input());
    expect(plan.lifts.map((lift) => [lift.exercise, lift.estimate?.e1rm ?? null])).toEqual([
      ["front_squat", 77.1],
      ["bent_over_row", null],
    ]);
    expect(plan.paces?.basis.date).toBe("2026-09-10");
    expect(plan.runBaseline).toEqual({ weeklyKm: 3.3, longestRunKm: 8, runsPerWeek: 0.5 });
  });

  it("keeps one weekly rhythm through a phase, so every chunk shares it", () => {
    const plan = buildWorkoutEnginePlan(input());
    const days = (week: number) => plan.weeks[week - 1].sessions.map((session) => session.day);
    expect(days(1)).toEqual(days(2));
    expect(days(1)).toEqual(days(4));
  });

  it("loads station doses from the race standard, minus the stations the athlete can't do", () => {
    const plan = buildWorkoutEnginePlan(input({ constraints: "no sled at my gym" }));
    const early = plan.stations.get("early");
    expect(early?.doses.map((dose) => dose.station)).not.toContain("sled_push");
    expect(early?.doses.find((dose) => dose.station === "wall_balls")?.load).toBe(4);
  });

  it("has no stations and no running backbone for a strength goal", () => {
    const plan = buildWorkoutEnginePlan(input({ lens: "strength" }));
    expect(plan.stations.size).toBe(0);
    expect(plan.runVolume).toEqual([]);
  });

  it.each([5, 10, 15, 25])("writes weeks that add up to their target from %i km a week", (km) => {
    const today = "2026-09-20";
    // Two runs a week for four weeks.
    const logs = Array.from({ length: 8 }, (_, index) => ({
      id: `r${index}`,
      date: addDaysToISODate(today, -Math.floor(index / 2) * 7 - (index % 2) * 3),
      focus: "Run",
      distanceMeters: km * 500,
      duration: km * 3.25,
    }));
    for (const daysPerWeek of [3, 4, 5, 6]) {
      const plan = buildWorkoutEnginePlan(
        input({ lens: "running", experience: "beginner", goal: "10k", daysPerWeek, logs }),
      );
      // Race week holds no programme of its own.
      for (const [index, week] of plan.weeks.slice(0, -1).entries()) {
        const outline = plan.outline.at(index);
        const volume = plan.runVolume.at(index);
        if (!outline || !volume) throw new Error(`nothing planned for week ${index + 1}`);
        const written = week.sessions
          .filter((session) => session.kind.endsWith("_run"))
          .map((session) => {
            const text = describeSession(session.kind, {
              lens: "running",
              phase: outline.phase,
              deload: outline.deload,
              paces: plan.paces,
              volume,
              distanceUnit: "km",
              weekSessions: week.sessions,
            });
            return Number(/(?:~|^)([\d.]+) km/.exec(text ?? "")?.[1]);
          });
        const total = written.reduce((sum, value) => sum + value, 0);
        // A beginner on 10 km a week was written 20 km against a target of 12.
        expect(total, `${daysPerWeek} days, week ${index + 1}`).toBeLessThanOrEqual(
          volume.weeklyKm + 1.5,
        );
      }
    }
  });

  /** The km a session's written line asks the athlete to run. */
  function writtenKm(text: string): number {
    const share = text.includes("deload") ? 0.5 : 1;
    const rounds: readonly (readonly [RegExp, number])[] = [
      [/^3-4 stations .* 800 m run/, 2.8],
      [/^4-5 stations .* 1 km run/, 4.5],
      [/^4 stations .* 1 km run/, 4],
      [/^3-4 short station doses with 500 m runs/, 1.5],
      [/^FULL race simulation: 8 x \(1 km run/, 8],
      [/^half simulation: 4 x \(1 km run/, 4],
      [/^mini simulation: 4 x \(500 m run/, 2],
    ];
    const round = rounds.find(([line]) => line.test(text));
    return round ? round[1] * share : Number(/(?:~|^)([\d.]+) km/.exec(text)?.[1]);
  }

  it.each([15, 25, 35])("counts the runs between the stations too, from %i km a week", (km) => {
    const logs = Array.from({ length: 8 }, (_, index) => ({
      id: `r${index}`,
      date: addDaysToISODate("2026-09-20", -Math.floor(index / 2) * 7 - (index % 2) * 3),
      focus: "Run",
      distanceMeters: km * 500,
      duration: km * 3.25,
    }));
    const plan = buildWorkoutEnginePlan(input({ totalWeeks: 12, daysPerWeek: 6, logs }));
    for (const { week, phase, deload } of plan.outline.slice(0, -1)) {
      const volume = plan.runVolume[week - 1];
      const fullSimulation = isRaceRehearsalWeek(plan.outline, week);
      const weekSessions = plan.weeks[week - 1].sessions;
      const total = weekSessions
        .filter((session) => session.kind !== "strength" && session.kind !== "easy_cardio")
        .map(({ kind }) =>
          describeSession(kind, {
            lens: "hyrox",
            phase,
            deload,
            paces: plan.paces,
            volume,
            distanceUnit: "km",
            weekSessions,
            fullSimulation,
          }),
        )
        .reduce((sum, text) => sum + writtenKm(text ?? ""), 0);
      // The full rehearsal is a race's 8 km, more than the smallest weeks hold.
      const room = fullSimulation && km === 15 ? 4 : 1.5;
      expect(total, `week ${week}`).toBeLessThanOrEqual(volume.weeklyKm + room);
    }
  });

  it("trains stations for a non-HYROX goal that asked for one as a focus area", () => {
    const plan = buildWorkoutEnginePlan(input({ lens: "general", focusAreas: ["wall_balls"] }));
    expect(plan.stations.has("early")).toBe(true);
  });
});
