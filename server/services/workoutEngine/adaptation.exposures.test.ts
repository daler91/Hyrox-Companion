/**
 * The plan trains a lift heavy once a week and light on a second day, and
 * takes both down in a deload week. A session is judged as the kind it was:
 * a hard light day used to pull the heavy days down 14%, and a deload that
 * felt as easy as prescribed raised the whole plan.
 */
import { describe, expect, it } from "vitest";

import { adaptPlan } from "./adaptation";
import { input, log, squatDay, squatSets, withState } from "./adaptation.testFixtures";

// The plan starts on Monday 14 September and deloads in weeks 4 and 8.
// Heavy on Mondays, light on Thursdays.
const PLAN = [
  squatDay("h3", "2026-09-28", 3, 100),
  squatDay("l3", "2026-10-01", 3, 90),
  squatDay("h4", "2026-10-05", 4, 90),
  squatDay("l4", "2026-10-08", 4, 80),
  squatDay("h5", "2026-10-12", 5, 102.5),
  squatDay("l5", "2026-10-15", 5, 90),
  squatDay("h6", "2026-10-19", 6, 105),
  squatDay("l6", "2026-10-22", 6, 92.5),
  squatDay("h7", "2026-10-26", 7, 107.5),
  squatDay("l7", "2026-10-29", 7, 95),
];
const DONE = [6, 6, 6, 6];
const SHORT = [6, 6, 5, 4];

interface Done {
  readonly rpe?: number;
  readonly reps?: number[];
  /** A load other than the plan's: an earlier pass changed it. */
  readonly load?: number;
}

/**
 * The plan with these sessions done and everything after the last of them
 * still to come. Only the last one is new; `leaveOut` takes days off the plan.
 */
function afterDoing(done: Record<string, Done>, leaveOut: readonly string[] = [], today?: string) {
  const days = PLAN.filter((day) => day.id in done).map((day) => {
    const { rpe = 8, reps = DONE, load = day.sets[0].weight ?? 0 } = done[day.id];
    return { day, rpe, reps, load };
  });
  const last = days.at(-1);
  if (!last) throw new Error("no session done");
  return adaptPlan(
    input({
      today: today ?? last.day.date,
      plan: withState({
        version: 1,
        runVdot: null,
        adaptedLogIds: days.slice(0, -1).map(({ day }) => day.id),
        updatedAt: "2026-09-14T00:00:00.000Z",
      }),
      logs: days.map(({ day, rpe }) => log(day.id, day.date, { rpe })),
      sets: days.flatMap(({ day, reps, load }) =>
        squatSets(day.id, day.date, reps, load, { reps: 6, weight: load }),
      ),
      upcoming: PLAN.filter((day) => day.date > last.day.date && !leaveOut.includes(day.id)),
    }),
  );
}

/** "l6 92.5 → 90" for every load a pass changed, soonest first. */
function changes(result: ReturnType<typeof adaptPlan>): string[] {
  return result.days.flatMap((day) =>
    day.changes.map((change) => `${day.planDayId} ${change.from} → ${change.to}`),
  );
}

describe("adaptPlan — the week's light day", () => {
  it("holds only the light days after one that felt very hard", () => {
    const result = afterDoing({ h5: {}, l5: { rpe: 9 } });

    // The heavy days used to come down with them: 105 → 90, 107.5 → 92.5.
    expect(changes(result)).toEqual(["l6 92.5 → 90", "l7 95 → 90"]);
    expect(result.days[0].rationale).toContain("Front Squat's lighter day repeats that load");
  });

  it("holds only the light days after one that fell short, then deloads only them", () => {
    expect(changes(afterDoing({ h5: {}, l5: { reps: SHORT } }))).toEqual([
      "l6 92.5 → 90",
      "l7 95 → 90",
    ]);

    // Held at 90 in week 6, and short of it again.
    const twice = afterDoing({
      l5: { reps: SHORT },
      h6: {},
      l6: { reps: SHORT, load: 90 },
    });
    expect(changes(twice)).toEqual(["l7 95 → 80"]);
    expect(twice.days[0].rationale).toContain("Front Squat's lighter day steps back 10%");
  });

  it("leaves the heavy days alone when the light day was the only one that week", () => {
    // The heavy day was moved off the week, so nothing in it says which this was.
    const result = afterDoing({ l5: { rpe: 9 } });

    expect(changes(result)).toEqual(["l6 92.5 → 90", "l7 95 → 90"]);
  });

  it("raises nothing for a light day that felt easy, or went a rep past its sets", () => {
    expect(afterDoing({ h5: {}, l5: { rpe: 5 } }).days).toEqual([]);
    expect(afterDoing({ h5: {}, l5: { reps: [7, 7, 7, 7] } }).days).toEqual([]);
  });

  it("raises the plan for a light day that beat the heavy ones", () => {
    const result = afterDoing({ h5: {}, l5: { reps: [12, 12, 12, 12] } });

    expect(changes(result)).toEqual([]);
    // 100 x 10 where 90 x 6 was asked: ahead of the 105 x 6 still to come.
    const stronger = adaptPlan(
      input({
        today: "2026-10-15",
        logs: [log("l5", "2026-10-15")],
        sets: [
          ...squatSets("h5", "2026-10-12", DONE, 102.5, { reps: 6, weight: 102.5 }),
          ...squatSets("l5", "2026-10-15", [10, 10, 10, 10], 105, { reps: 6, weight: 90 }),
        ],
        upcoming: PLAN.slice(6),
      }),
    );
    expect(changes(stronger).at(0)).toBe("h6 105 → 110");
  });

  it("does not call a plan that climbs a plate within the week a light day", () => {
    const climbing = [squatDay("mon", "2026-10-19", 6, 45), squatDay("thu", "2026-10-22", 6, 47.5)];
    const result = adaptPlan(
      input({
        today: "2026-10-15",
        logs: [log("c2", "2026-10-15")],
        sets: [
          ...squatSets("c1", "2026-10-12", DONE, 40, { reps: 6, weight: 40 }),
          ...squatSets("c2", "2026-10-15", SHORT, 42.5, { reps: 6, weight: 42.5 }),
        ],
        upcoming: climbing,
      }),
    );
    expect(changes(result)).toEqual(["mon 45 → 42.5", "thu 47.5 → 42.5"]);
  });

  it("measures work of the athlete's own against the heavy day, not the light one before it", () => {
    // Monday's session, done off the plan at the plan's own load. Against
    // Thursday's 90 kg it read 14% ahead and raised everything 5%. Monday's own
    // plan day is still on the plan, not ticked off.
    const result = adaptPlan(
      input({
        today: "2026-10-12",
        logs: [log("own", "2026-10-12")],
        sets: squatSets("own", "2026-10-12", DONE, 102.5, null),
        upcoming: PLAN.slice(4),
      }),
    );
    expect(result.days).toEqual([]);
  });
});

describe("adaptPlan — a deload week", () => {
  it("raises nothing for a deload that felt as easy as it was meant to", () => {
    expect(afterDoing({ h3: {}, l3: {}, h4: { rpe: 6 } }).days).toEqual([]);
    expect(afterDoing({ h3: {}, l3: {}, h4: { rpe: 6 }, l4: { rpe: 5 } }).days).toEqual([]);
    // Two reps more than asked, at a load two weeks old.
    expect(afterDoing({ h3: {}, l3: {}, h4: { reps: [8, 8, 8, 8] } }).days).toEqual([]);
  });

  it("goes back to the load it eased off from after a deload that went badly", () => {
    for (const bad of [{ rpe: 9 }, { reps: SHORT }]) {
      const result = afterDoing({ h3: {}, l3: {}, h4: bad });

      // Held at the deload's own 90 kg, week 5 came down 12%.
      expect(changes(result)).toEqual(["h5 102.5 → 100", "h6 105 → 102.5", "h7 107.5 → 105"]);
      expect(result.days[0].rationale).toContain(
        "in a deload week, so Front Squat goes back to 100 kg",
      );
    }
  });

  it("holds nothing after a bad deload with no earlier load to go back to", () => {
    expect(afterDoing({ h4: { rpe: 9 } }).days).toEqual([]);
  });

  it("still follows a plan that climbs through the week the generator would deload", () => {
    const result = adaptPlan(
      input({
        today: "2026-10-06",
        logs: [log("w4", "2026-10-06", { rpe: 6 })],
        sets: [
          ...squatSets("w3", "2026-09-29", DONE, 80, { reps: 6, weight: 80 }),
          ...squatSets("w4", "2026-10-06", DONE, 82.5, { reps: 6, weight: 82.5 }),
        ],
      }),
    );
    expect(changes(result)).toEqual(["a 85 → 87.5", "b 87.5 → 90"]);
  });
});

describe("adaptPlan — the heavy day, with lighter ones in between", () => {
  it("repeats a missed load on the next heavy day, past the light day and the deload", () => {
    const result = afterDoing({ h3: { reps: SHORT } });

    // The light day used to count as the repeat, so week 5 went on to 102.5.
    expect(changes(result)).toEqual(["h5 102.5 → 100", "h6 105 → 102.5"]);
  });

  it("deloads after the same load is missed twice, whatever the light day between did", () => {
    const result = afterDoing({
      h5: { reps: SHORT, load: 105 },
      l5: { rpe: 6 },
      h6: { reps: SHORT },
    });

    // 105 x 0.9 = 94.5 → 92.5.
    expect(changes(result)).toEqual(["h7 107.5 → 92.5"]);
    expect(result.days[0].rationale).toContain("4x6 @ 105 kg was missed twice in a row");
  });

  it("does not call two misses a row when the heavy day between them was done", () => {
    const result = afterDoing({
      h5: { reps: SHORT, load: 105 },
      l5: { load: 105 },
      h6: { reps: SHORT },
    });

    expect(changes(result)).toEqual(["h7 107.5 → 105"]);
  });
});

describe("adaptPlan — returning from a break", () => {
  const today = "2026-10-26";

  it("comes back at the last heavy day, not at the light one after it", () => {
    const result = afterDoing(
      { h3: { load: 97.5 }, h5: {}, l5: {} },
      ["h6", "l6", "h7", "l7"],
      today,
    );
    expect(result.days).toEqual([]);

    const back = adaptPlan(
      input({
        today,
        logs: [],
        sets: [
          ...squatSets("h3", "2026-09-28", DONE, 100, { reps: 6, weight: 100 }),
          ...squatSets("l3", "2026-10-01", DONE, 90, { reps: 6, weight: 90 }),
          ...squatSets("h5", "2026-10-12", DONE, 102.5, { reps: 6, weight: 102.5 }),
          ...squatSets("l5", "2026-10-15", DONE, 90, { reps: 6, weight: 90 }),
        ],
        upcoming: [squatDay("back", "2026-10-30", 7, 107.5)],
      }),
    );
    // Fifteen days off costs nothing: the last heavy load, where 90 kg was the last session.
    expect(changes(back)).toEqual(["back 107.5 → 102.5"]);
    expect(back.days[0].rationale).toContain(
      "It has been 2 weeks since your last Front Squat, and your last full session of it was 102.5 kg x 6",
    );
  });

  it("comes back at the load before a deload week", () => {
    const result = adaptPlan(
      input({
        today,
        logs: [],
        sets: [
          ...squatSets("h2", "2026-09-21", DONE, 97.5, { reps: 6, weight: 97.5 }),
          ...squatSets("h3", "2026-09-28", DONE, 100, { reps: 6, weight: 100 }),
          ...squatSets("h4", "2026-10-05", [6, 6], 90, { reps: 6, weight: 90 }),
        ],
        upcoming: [squatDay("back", "2026-10-26", 7, 107.5)],
      }),
    );
    // Three weeks off: 100 less 2.5%.
    expect(changes(result)).toEqual(["back 107.5 → 97.5"]);
  });
});
