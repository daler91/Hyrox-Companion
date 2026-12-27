import { describe, expect, it } from "vitest";

import { planShortenedPrescription, type ShortenableSet } from "./shorten";

function set(id: string, overrides: Partial<ShortenableSet> = {}): ShortenableSet {
  return {
    id,
    exerciseName: "back_squat",
    customLabel: null,
    blockId: null,
    setNumber: 1,
    sortOrder: 0,
    reps: null,
    plannedReps: null,
    weight: null,
    plannedWeight: null,
    distance: null,
    plannedDistance: null,
    time: null,
    plannedTime: null,
    distanceUnit: null,
    ...overrides,
  };
}

const KM = { blockCount: 0, distanceUnit: "km" } as const;

describe("planShortenedPrescription", () => {
  it("drops the last sets of an exercise with several", () => {
    const intervals = [1, 2, 3, 4, 5].map((n) =>
      set(`i${n}`, { exerciseName: "interval_run", setNumber: n, plannedDistance: 1000 }),
    );
    const plan = planShortenedPrescription(intervals, KM);

    expect(plan.deleteSetIds).toEqual(["i4", "i5"]);
    expect(plan.setUpdates).toEqual([]);
    expect(plan.changes).toEqual([{ label: "Intervals", from: "5 sets", to: "3 sets" }]);
    expect(plan.remainingSets.map((s) => s.id)).toEqual(["i1", "i2", "i3"]);
    expect(plan.notes).toEqual([]);
    expect(plan.needsInstruction).toBe(false);
  });

  it("keeps at least one set, and orders by set number rather than row order", () => {
    const squats = [set("b", { setNumber: 2, plannedReps: 5 }), set("a", { setNumber: 1, plannedReps: 5 })];
    const plan = planShortenedPrescription(squats, KM);
    expect(plan.deleteSetIds).toEqual(["b"]);
    expect(plan.changes).toEqual([{ label: "Back Squat", from: "2 sets", to: "1 set" }]);
  });

  it("scales a single continuous effort, keeping its pace", () => {
    const run = set("run", { exerciseName: "long_run", plannedDistance: 10000, plannedTime: 60 });
    const plan = planShortenedPrescription([run], KM);

    expect(plan.deleteSetIds).toEqual([]);
    expect(plan.setUpdates).toEqual([{ id: "run", plannedDistance: 6000, plannedTime: 36 }]);
    expect(plan.changes).toEqual([{ label: "Long Run", from: "10 km", to: "6 km" }]);
    expect(plan.remainingSets[0]).toMatchObject({ plannedDistance: 6000, plannedTime: 36 });
  });

  it("scales each part of a run written as several, instead of keeping only its warm-up", () => {
    const run = (id: string, setNumber: number, overrides: Partial<ShortenableSet>) =>
      set(id, { exerciseName: "run", setNumber, ...overrides });
    const plan = planShortenedPrescription(
      [
        run("warm-up", 1, { plannedDistance: 2000 }),
        run("main", 2, { plannedDistance: 10000, plannedTime: 50 }),
      ],
      KM,
    );
    expect(plan.deleteSetIds).toEqual([]);
    expect(plan.setUpdates).toEqual([
      { id: "warm-up", plannedDistance: 1200 },
      { id: "main", plannedDistance: 6000, plannedTime: 30 },
    ]);
    expect(plan.changes).toEqual([
      { label: "Run", from: "2 km", to: "1.2 km" },
      { label: "Run", from: "10 km", to: "6 km" },
    ]);
    // The same when one part is written by distance and the other by time.
    const mixed = planShortenedPrescription(
      [run("warm-up", 1, { plannedDistance: 2000 }), run("main", 2, { plannedTime: 40 })],
      KM,
    );
    expect(mixed.setUpdates).toEqual([
      { id: "warm-up", plannedDistance: 1200 },
      { id: "main", plannedTime: 24 },
    ]);
  });

  it("cuts the reps of an interval session and leaves its warm-up", () => {
    const rows = [2000, 1000, 1000, 1000, 1000, 1000].map((plannedDistance, index) =>
      set(`r${index}`, { exerciseName: "run", setNumber: index + 1, plannedDistance }),
    );
    const plan = planShortenedPrescription(rows, KM);
    expect(plan.deleteSetIds).toEqual(["r4", "r5"]);
    expect(plan.changes).toEqual([{ label: "Run", from: "6 sets", to: "4 sets" }]);
  });

  it.each([
    { name: "a ramp to three working sets", weights: [60, 80, 100, 100, 100], kept: [80, 100, 100] },
    { name: "a ramp to one top set", weights: [60, 70, 80, 90, 100], kept: [80, 90, 100] },
    { name: "one warm-up and one working set", weights: [60, 100], kept: [100] },
    { name: "a back-off set", weights: [100, 100, 100, 60], kept: [100, 100] },
    { name: "sets of one weight", weights: [100, 100, 100, 100, 100], kept: [100, 100, 100] },
  ])("drops the lightest sets first: $name", ({ weights, kept }) => {
    const rows = weights.map((plannedWeight, index) =>
      set(`s${index}`, { setNumber: index + 1, plannedReps: 5, plannedWeight }),
    );
    const plan = planShortenedPrescription(rows, KM);
    expect(plan.remainingSets.map((row) => row.plannedWeight)).toEqual(kept);
    expect(plan.deleteSetIds).toHaveLength(weights.length - kept.length);
  });

  it("keeps the pace of a short effort, whose time is not a whole number of minutes", () => {
    const ski = set("ski", { exerciseName: "skierg", plannedDistance: 500, plannedTime: 2.1 });
    const [update] = planShortenedPrescription([ski], KM).setUpdates;
    // 2:06 per 500 m before and after; whole minutes made it 1:40.
    expect(update).toEqual({ id: "ski", plannedDistance: 300, plannedTime: 1.26 });
  });

  it("scales a time under five minutes in 5-second steps", () => {
    const hold = (plannedTime: number) =>
      planShortenedPrescription([set("p", { exerciseName: "plank", plannedTime })], KM);
    expect(hold(1).changes).toEqual([{ label: "Plank", from: "1 min", to: "35 s" }]);
    expect(hold(4).changes).toEqual([{ label: "Plank", from: "4 min", to: "2:25 min" }]);
    expect(hold(1).setUpdates).toEqual([{ id: "p", plannedTime: 0.58 }]);
  });

  it("rounds a scaled distance in feet to tenths of a mile for a miles athlete", () => {
    const run = set("run", { exerciseName: "easy_run", distance: 26400, distanceUnit: "ft" }); // 5 mi
    const plan = planShortenedPrescription([run], { blockCount: 0, distanceUnit: "miles" });
    expect(plan.setUpdates).toEqual([{ id: "run", distance: 15840 }]); // 3 mi
    expect(plan.changes).toEqual([{ label: "Easy Run", from: "5 miles", to: "3 miles" }]);
  });

  it("scales a timed effort and high-rep station work, but not a heavy single", () => {
    const plan = planShortenedPrescription(
      [
        set("row", { exerciseName: "rowing", plannedTime: 20 }),
        set("wb", { exerciseName: "wall_balls", plannedReps: 100 }),
        set("dl", { exerciseName: "deadlift", plannedReps: 3 }),
        set("custom", { exerciseName: "custom", customLabel: "Sandbag carry", plannedDistance: 500 }),
      ],
      KM,
    );
    expect(plan.setUpdates).toEqual([
      { id: "row", plannedTime: 12 },
      { id: "wb", plannedReps: 60 },
      { id: "custom", plannedDistance: 300 },
    ]);
    expect(plan.changes).toEqual([
      { label: "Rowing", from: "20 min", to: "12 min" },
      { label: "Wall Balls", from: "100 reps", to: "60 reps" },
      { label: "Sandbag carry", from: "500 m", to: "300 m" },
    ]);
    expect(plan.remainingSets.find((s) => s.id === "dl")).toMatchObject({ plannedReps: 3 });
  });

  it("scales whichever of the planned and logged values a legacy row carries", () => {
    const plan = planShortenedPrescription([set("run", { exerciseName: "easy_run", distance: 8000 })], KM);
    expect(plan.setUpdates).toEqual([{ id: "run", distance: 4800 }]);
  });

  it("leaves timed blocks alone and says so", () => {
    const blockSets = [1, 2, 3].map((n) => set(`e${n}`, { blockId: "emom", setNumber: n, plannedReps: 10 }));
    const plan = planShortenedPrescription(blockSets, { blockCount: 1, distanceUnit: "km" });
    expect(plan.deleteSetIds).toEqual([]);
    expect(plan.setUpdates).toEqual([]);
    expect(plan.remainingSets).toHaveLength(3);
    expect(plan.notes).toEqual([
      {
        code: "blocks_not_trimmed",
        tone: "info",
        message: "Timed blocks stay as written — stop after about 60% of the rounds.",
      },
    ]);
    expect(plan.needsInstruction).toBe(true);
  });

  it("falls back to an instruction when there is no exercise table", () => {
    const plan = planShortenedPrescription([], KM);
    expect(plan.notes.map((note) => note.code)).toEqual(["not_trimmable"]);
    expect(plan.needsInstruction).toBe(true);
  });
  it("scales a legacy logged time on a row with no planned time or distance", () => {
    const plan = planShortenedPrescription([set("row", { exerciseName: "rowing", time: 30 })], KM);
    expect(plan.setUpdates).toEqual([{ id: "row", time: 18 }]);
    expect(plan.changes).toEqual([{ label: "Rowing", from: "30 min", to: "18 min" }]);
  });

  it("leaves a heavy single alone and tells the athlete to stop early instead", () => {
    const plan = planShortenedPrescription([set("dl", { exerciseName: "deadlift", plannedReps: 5 })], KM);
    expect(plan.setUpdates).toEqual([]);
    expect(plan.changes).toEqual([]);
    expect(plan.remainingSets.map((s) => s.id)).toEqual(["dl"]);
    expect(plan.needsInstruction).toBe(true);
  });

  it("does not round a tiny distance up to the original", () => {
    const tiny = planShortenedPrescription([set("c", { exerciseName: "custom", plannedDistance: 15 })], KM);
    expect(tiny.setUpdates).toEqual([{ id: "c", plannedDistance: 10 }]);
    const floor = planShortenedPrescription([set("c", { exerciseName: "custom", plannedDistance: 10 })], KM);
    expect(floor.setUpdates).toEqual([]);
    expect(floor.needsInstruction).toBe(true);
  });

  it("rounds a short stamped-feet distance to tens of feet", () => {
    const run = set("run", { exerciseName: "easy_run", distance: 2005, distanceUnit: "ft" });
    const plan = planShortenedPrescription([run], { blockCount: 0, distanceUnit: "miles" });
    expect(plan.setUpdates).toEqual([{ id: "run", distance: 1200 }]);
  });

  it("breaks set-number ties by sort order and honours a custom keep fraction", () => {
    const sets = [
      set("late", { setNumber: 1, sortOrder: 2, plannedReps: 5 }),
      set("early", { setNumber: 1, sortOrder: 1, plannedReps: 5 }),
    ];
    const plan = planShortenedPrescription(sets, { blockCount: 0, distanceUnit: "km", keep: 0.5 });
    expect(plan.keepFraction).toBe(0.5);
    expect(plan.deleteSetIds).toEqual(["late"]);
  });

  it("keeps non-block sets cuttable while blocks stay, and reports the block note", () => {
    const sets = [
      set("blk", { blockId: "emom", plannedReps: 10 }),
      ...[1, 2, 3, 4].map((n) => set(`s${n}`, { exerciseName: "sled_push", setNumber: n, plannedDistance: 50 })),
    ];
    const plan = planShortenedPrescription(sets, { blockCount: 1, distanceUnit: "km" });
    expect(plan.deleteSetIds).toEqual(["s3", "s4"]);
    expect(plan.remainingSets.map((s) => s.id)).toEqual(["blk", "s1", "s2"]);
    expect(plan.notes.map((n) => n.code)).toEqual(["blocks_not_trimmed"]);
    expect(plan.needsInstruction).toBe(true);
  });
});
