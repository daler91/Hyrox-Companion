import { describe, expect, it } from "vitest";

import {
  epley,
  previousAtThisLoad,
  type ProgressionSet,
  suggestNextTarget,
  unmetPrescription,
} from "./progression";

describe("epley", () => {
  it("estimates 1RM from weight and reps", () => {
    expect(epley(100, 5)).toBeCloseTo(116.6667, 3);
    expect(epley(100, 0)).toBe(100);
  });
});

describe("unmetPrescription", () => {
  it("is null when nothing was prescribed", () => {
    const sets: ProgressionSet[] = [
      { reps: 5, weight: 100 },
      { reps: 5, weight: 100 },
    ];
    expect(unmetPrescription(sets)).toBeNull();
  });

  it("is null when the prescription was met or exceeded", () => {
    const sets: ProgressionSet[] = [
      { reps: 5, weight: 100, plannedReps: 5, plannedWeight: 100 },
      { reps: 6, weight: 102.5, plannedReps: 5, plannedWeight: 100 },
    ];
    expect(unmetPrescription(sets)).toBeNull();
  });

  it("returns the prescription when a set fell short on reps or weight", () => {
    const shortOnReps: ProgressionSet[] = [
      { reps: 3, weight: 100, plannedReps: 5, plannedWeight: 100 },
    ];
    expect(unmetPrescription(shortOnReps)).toEqual({ reps: 5, weight: 100 });

    const shortOnWeight: ProgressionSet[] = [
      { reps: 5, weight: 90, plannedReps: 5, plannedWeight: 100 },
    ];
    expect(unmetPrescription(shortOnWeight)).toEqual({ reps: 5, weight: 100 });
  });

  it("treats an unlogged reps/weight as zero rather than throwing", () => {
    const sets: ProgressionSet[] = [{ plannedReps: 5, plannedWeight: 100 }];
    expect(unmetPrescription(sets)).toEqual({ reps: 5, weight: 100 });
  });

  it("is null when the prescription is not uniform across sets", () => {
    const sets: ProgressionSet[] = [
      { reps: 3, weight: 100, plannedReps: 5, plannedWeight: 100 },
      { reps: 3, weight: 100, plannedReps: 6, plannedWeight: 100 },
    ];
    expect(unmetPrescription(sets)).toBeNull();
  });

  it("is null when a set has no planned reps/weight at all", () => {
    const sets: ProgressionSet[] = [
      { reps: 3, weight: 100, plannedReps: 5, plannedWeight: 100 },
      { reps: 3, weight: 100 },
    ];
    expect(unmetPrescription(sets)).toBeNull();
  });

  // NOT tested: a fallen-short prescription at plannedWeight <= 0 (a
  // bodyweight-only exercise prescribed with no added load). The source
  // returns null there unconditionally, which also suppresses a genuine
  // rep-count miss that doesn't depend on weight at all — the callers
  // (suggestNextTarget's "repeat" path) don't need weight math to repeat a
  // missed rep target, so this reads as an oversight rather than intended
  // behavior. Flagged in the PR instead of pinned as correct: see "Suspected
  // bugs".
});

describe("previousAtThisLoad", () => {
  const session = (planned: number, reps = [5, 5, 5]): ProgressionSet[] =>
    reps.map((done) => ({ reps: done, weight: planned, plannedReps: 5, plannedWeight: planned }));
  const heavy = session(100, [5, 4, 3]);

  it("looks past a light day to the last session at this load", () => {
    const before = session(100, [5, 5, 4]);
    expect(previousAtThisLoad(heavy, [session(90), before])).toBe(before);
  });

  it("looks past a heavy day too, for a light one", () => {
    const before = session(90);
    expect(previousAtThisLoad(session(90, [5, 4, 4]), [session(100), before])).toBe(before);
  });

  it("takes the session just before when it was at about this load", () => {
    const lighterByAPlate = session(97.5);
    expect(previousAtThisLoad(heavy, [lighterByAPlate, session(100)])).toBe(lighterByAPlate);
  });

  it("looks no further back than two sessions", () => {
    expect(previousAtThisLoad(heavy, [session(90), session(90), session(100)])).toBeUndefined();
    expect(previousAtThisLoad(heavy, [])).toBeUndefined();
  });

  it("reads a session nothing was prescribed for by what was lifted", () => {
    const own: ProgressionSet[] = [
      { reps: 5, weight: 60 },
      { reps: 5, weight: 100 },
    ];
    expect(previousAtThisLoad(heavy, [own])).toBe(own);
  });

  it("gives the deload its second miss with a light day in between", () => {
    const earlier = [session(90), session(100, [5, 5, 4])];
    const args = { category: "strength", weightUnit: "kg", exerciseName: "back_squat" } as const;

    expect(
      suggestNextTarget(heavy, { ...args, previousSets: previousAtThisLoad(heavy, earlier) }),
    ).toMatchObject({ weight: 90, step: { field: "deload" } });
  });
});
