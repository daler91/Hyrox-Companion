import { minutes } from "@shared/units";
import { describe, expect, it } from "vitest";

import { athletesOwnFirst, combinedMetrics, type CombinedSource } from "./combinedMetrics";

const EMPTY: CombinedSource = {
  source: "manual",
  focus: "Run",
  accessory: null,
  duration: null,
  calories: null,
  rpe: null,
  distanceMeters: null,
  elevationGain: null,
  avgHeartrate: null,
  maxHeartrate: null,
  avgSpeed: null,
  maxSpeed: null,
  avgCadence: null,
  avgWatts: null,
  sufferScore: null,
  startedAt: null,
  timeOfDayMin: null,
  countsAsTraining: true,
};

const typed = (over: Partial<CombinedSource>): CombinedSource => ({ ...EMPTY, ...over });
const imported = (over: Partial<CombinedSource>): CombinedSource => ({
  ...EMPTY,
  source: "strava",
  ...over,
});

const RUN_START = new Date("2026-05-01T06:30:00Z");

describe("combinedMetrics: one session recorded twice", () => {
  const log = typed({ duration: minutes(50), rpe: 7, timeOfDayMin: 390 });
  const recording = imported({
    duration: minutes(49),
    calories: 610,
    distanceMeters: 10_020,
    elevationGain: 45,
    avgHeartrate: 152,
    maxHeartrate: 171,
    avgSpeed: 3.4,
    maxSpeed: 4.6,
    avgCadence: 172,
    sufferScore: 80,
    startedAt: RUN_START,
  });

  it.each([
    ["the log first", [log, recording]],
    ["the import first", [recording, log]],
  ])(
    "keeps what the athlete typed and fills the rest from the recording, %s",
    (_label, sources) => {
      expect(combinedMetrics(sources, { sameSession: true })).toEqual({
        duration: 50,
        calories: 610,
        rpe: 7,
        distanceMeters: 10_020,
        elevationGain: 45,
        avgHeartrate: 152,
        maxHeartrate: 171,
        avgSpeed: 3.4,
        maxSpeed: 4.6,
        avgCadence: 172,
        sufferScore: 80,
        startedAt: RUN_START,
        timeOfDayMin: 390,
      });
    },
  );

  it("leaves out a recorded maximum below the average the athlete typed", () => {
    const metrics = combinedMetrics([typed({ avgHeartrate: 175 }), recording], {
      sameSession: true,
    });

    expect(metrics.avgHeartrate).toBe(175);
    expect(metrics.maxHeartrate).toBeUndefined();
  });
});

describe("combinedMetrics: parts of one workout", () => {
  const parts = (...sources: CombinedSource[]) => combinedMetrics(sources, { sameSession: false });

  it("adds up two runs and weighs their averages by time", () => {
    const metrics = parts(
      imported({
        duration: minutes(20),
        calories: 200,
        distanceMeters: 3000,
        avgHeartrate: 130,
        maxHeartrate: 145,
        rpe: 3,
        avgSpeed: 2.5,
      }),
      imported({
        duration: minutes(40),
        calories: 520,
        distanceMeters: 8000,
        avgHeartrate: 160,
        maxHeartrate: 181,
        rpe: 8,
        avgSpeed: 3.3,
      }),
    );

    expect(metrics).toMatchObject({
      duration: 60,
      calories: 720,
      distanceMeters: 11_000,
      avgHeartrate: 150,
      maxHeartrate: 181,
      rpe: 6,
    });
    // One part's speed is not the whole workout's.
    expect(metrics.avgSpeed).toBeUndefined();
  });

  it("does not spread a run's distance over the lifting after it", () => {
    const run = imported({ duration: minutes(25), distanceMeters: 5000 });

    // As a "Run + Lift" log, 5 km in 70 minutes would read as a 14 min/km run.
    expect(
      parts(run, typed({ focus: "Lift", duration: minutes(45) })).distanceMeters,
    ).toBeUndefined();
    expect(
      parts(run, imported({ focus: "Ride", duration: minutes(45), distanceMeters: 20_000 }))
        .distanceMeters,
    ).toBeUndefined();
  });

  it("leaves out a heart rate measured for less than half of the workout", () => {
    const warmUp = imported({ duration: minutes(10), avgHeartrate: 120, maxHeartrate: 135 });
    const main = imported({ duration: minutes(60), avgHeartrate: 155, maxHeartrate: 178 });
    const unmeasured = typed({ focus: "Lift", duration: minutes(60) });

    expect(parts(warmUp, unmeasured).avgHeartrate).toBeUndefined();
    expect(parts(main, unmeasured).avgHeartrate).toBe(155);
  });

  it("keeps the athlete's rating when the longer part has none", () => {
    const run = imported({ duration: minutes(50) });

    expect(parts(run, typed({ focus: "Lift", duration: minutes(40), rpe: 8 })).rpe).toBe(8);
  });

  it("counts parts alike when one has no time", () => {
    expect(parts(typed({ rpe: 6 }), typed({ rpe: 8, duration: minutes(60) })).rpe).toBe(7);
  });

  it("takes the start of whichever part came first, in the athlete's own time", () => {
    const run = imported({ startedAt: RUN_START });
    const start = (timeOfDayMin: number) => {
      const metrics = combinedMetrics([typed({ timeOfDayMin }), run], {
        sameSession: false,
        timezone: "America/New_York",
      });
      return [metrics.startedAt, metrics.timeOfDayMin];
    };

    // 06:30 UTC is 02:30 in New York: after 01:00, before 05:00.
    expect(start(60)).toEqual([undefined, 60]);
    expect(start(300)).toEqual([RUN_START, undefined]);
  });

  it("keeps both accessory texts", () => {
    expect(
      parts(typed({ accessory: "3x12 curls" }), typed({ accessory: "Plank 3x1 min" })).accessory,
    ).toBe("3x12 curls\n---\nPlank 3x1 min");
  });

  it("has no figure the parts don't have", () => {
    expect(parts(typed({}), typed({}))).toEqual({});
  });

  it("counts as training unless none of it did", () => {
    const walk = imported({ countsAsTraining: false });

    expect(parts(walk, walk).countsAsTraining).toBe(false);
    expect(parts(walk, typed({})).countsAsTraining).toBeUndefined();
  });
});

describe("athletesOwnFirst", () => {
  it("puts the athlete's logs before the imports and otherwise keeps the order", () => {
    const logs = ["garmin", "manual", "strava", null].map((source) => ({ source }));

    expect(athletesOwnFirst(logs).map((log) => log.source)).toEqual([
      "manual",
      null,
      "garmin",
      "strava",
    ]);
  });
});
