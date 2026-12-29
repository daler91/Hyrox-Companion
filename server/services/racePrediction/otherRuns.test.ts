import { getRaceReference } from "@shared/raceSpec";
import { describe, expect, it } from "vitest";

import type { LoggedExerciseSetWithDate } from "../../storage/shared";
import { buildRacePredictionFeatures } from "./featureBuilder";

const NOW = new Date("2026-05-30T12:00:00Z");
const MEDIAN_LEGS = getRaceReference("open", "male").runLegBenchmarkSeconds;
const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

let logSeq = 0;
function run(
  exerciseName: string,
  km: number | null,
  minutes: number | null,
  fields: { date?: string; workoutLogId?: string; distanceUnit?: string } = {},
): LoggedExerciseSetWithDate {
  return {
    exerciseName,
    workoutLogId: `run-${logSeq++}`,
    distance: km == null ? null : km * 1000,
    time: minutes,
    weight: null,
    reps: null,
    date: "2026-05-20",
    ...fields,
  } as unknown as LoggedExerciseSetWithDate;
}

const predict = (sets: LoggedExerciseSetWithDate[], distanceUnit = "km") =>
  buildRacePredictionFeatures(
    sets,
    { division: "open", gender: "male", weightUnit: "kg", distanceUnit },
    NOW,
  );
const six = (exerciseName: string, km: number, minutes: number) =>
  Array.from({ length: 6 }, () => run(exerciseName, km, minutes));
/** The average predicted run leg, in seconds. */
const legOf = (sets: LoggedExerciseSetWithDate[]) =>
  mean(
    predict(sets)
      .baselineSegments.filter((s) => s.kind === "run")
      .map((s) => s.estimatedSeconds),
  );

describe("race run legs from runs that are not timed 1 km efforts", () => {
  // All three gave the field's median finish.
  it("tells a fast runner from a slow one, and both from no running", () => {
    const fast = predict(six("run", 5, 18 + 20 / 60)).deterministicFinishSeconds;
    const slow = predict(six("run", 5, 35)).deterministicFinishSeconds;
    const none = predict([]).deterministicFinishSeconds;
    expect(fast).toBeLessThan(none - 300);
    expect(slow).toBeGreaterThan(none + 300);
  });

  it("marks the legs as logged, and says where they came from", () => {
    const features = predict(six("run", 5, 28));
    expect(features.runsInferred).toBe(true);
    expect(features.dataCompleteness.hasRunData).toBe(true);
    expect(features.runFeature).toMatchObject({ sampleSize: 6, lastTrainedDaysAgo: 10 });
    const legs = features.baselineSegments.filter((s) => s.kind === "run");
    expect(legs.map((s) => [s.basis, s.sampleSize])).toEqual(legs.map(() => ["logged", 6]));
  });

  // One athlete (about a 24:00 5 km), by the Daniels-Gilbert paces. Whichever
  // kind of run they log, the legs should land near their half-marathon pace
  // of 5:15/km (315 s), not at each run's own pace.
  it.each([
    ["easy_run", 8, 8 * 6.4],
    ["long_run", 16, 16 * 6.5],
    ["tempo_run", 6, 6 * (5 + 5 / 60)],
    ["interval_run", 0.8, 0.8 * (4 + 40 / 60)],
  ])("reads the same fitness from a %s", (name, km, minutes) => {
    expect(legOf(six(name, km, minutes))).toBeGreaterThan(290);
    expect(legOf(six(name, km, minutes))).toBeLessThan(320);
  });

  it("reads a run of unknown effort between an easy one and a tempo one", () => {
    const [easy, unknown, tempo] = ["easy_run", "run", "tempo_run"].map((n) =>
      legOf(six(n, 5, 27)),
    );
    expect(unknown).toBeGreaterThan(easy);
    expect(unknown).toBeLessThan(tempo);
    expect(legOf(six("treadmill_run", 5, 27))).toBe(unknown);
  });

  it("goes by timed 1 km efforts alone when there are any", () => {
    const timed = run("run_1k", 1, 4.5, { date: "2025-01-10" });
    const mixed = predict([timed, ...six("run", 5, 35)]);
    expect(mixed.runsInferred).toBe(false);
    expect(mixed.runFeature).toEqual(predict([timed]).runFeature);
  });

  it("reads a long run logged as Run 1K as a run, not as nothing", () => {
    const features = predict([run("run_1k", 5, 35)]);
    expect(features.runsInferred).toBe(true);
    expect(features.runFeature.medianSeconds).toBe(
      predict([run("run", 5, 35)]).runFeature.medianSeconds,
    );
  });

  it("counts a session once, however many reps it has", () => {
    const reps = Array.from({ length: 5 }, () =>
      run("interval_run", 1, 4.5, { workoutLogId: "w" }),
    );
    expect(predict(reps).runFeature.sampleSize).toBe(1);
  });

  it("reads the distance in the unit it was logged in", () => {
    const miles = { ...run("run", null, 28), distance: 16404, distanceUnit: "ft" };
    const metric = run("run", 5, 28, { distanceUnit: "m" });
    expect(predict([miles]).runFeature.medianSeconds).toBeCloseTo(
      predict([metric], "miles").runFeature.medianSeconds ?? 0,
      0,
    );
  });

  it.each([
    ["older than 90 days", run("run", 5, 25, { date: "2026-02-28" })],
    ["with no distance", run("run", null, 25)],
    ["with no time", run("run", 5, null)],
    ["shorter than a lap", run("interval_run", 0.2, 0.7)],
    ["faster than anyone runs", run("run", 20, 40)],
    ["that is a walk", run("walking", 5, 50)],
  ])("ignores one %s", (_why, set) => {
    const features = predict([set]);
    expect(features.runsInferred).toBe(false);
    expect(features.dataCompleteness.hasRunData).toBe(false);
    const legs = features.baselineSegments.filter((s) => s.kind === "run");
    expect(legs.map((s) => s.estimatedSeconds)).toEqual(MEDIAN_LEGS);
  });
});
