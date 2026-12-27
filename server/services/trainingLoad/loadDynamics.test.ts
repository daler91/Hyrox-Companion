import { addDaysToISODate as addDays } from "@shared/dateUtils";
import type { WorkoutLog } from "@shared/schema";
import { minutes } from "@shared/units";
import { describe, expect, it } from "vitest";

import { calculateTrainingLoad } from "../trainingLoadService";
import { makeWorkoutLog } from "../trainingLoadService.testHelpers";

/**
 * C11 (CODEBASE_ANALYSIS_2026-10-03): both EWMAs used to be seeded with the
 * first logged day's UTSS, and that one day still made up ~40% of chronic load
 * when the ACWR gate opened on day 14. Driven through the real
 * `calculateTrainingLoad`, because the zone the governor acts on is what the
 * athlete sees.
 */
const FIRST_DAY = "2026-04-01";

/** 60 min at RPE 6: 79.2 UTSS, the steady day every scenario returns to. */
function steadyLog(date: string): WorkoutLog {
  return makeWorkoutLog({ id: `steady-${date}`, date, duration: minutes(60), rpe: 6 });
}

/** The ACWR zone on each day from the gate opening (day 14) to `lastDay`. */
function gatedZones(logs: WorkoutLog[], lastDay: number): { date: string; zone: string }[] {
  const currentDate = addDays(FIRST_DAY, lastDay - 1);
  const { dailyLoads } = calculateTrainingLoad(logs, [], [], { currentDate });
  return dailyLoads
    .filter((d) => d.date >= addDays(FIRST_DAY, 13))
    .map((d) => ({ date: d.date, zone: d.zone }));
}

/** A first session of the given size, then a steady day every day to `lastDay`. */
function firstSessionThenSteady(first: Partial<WorkoutLog>, lastDay: number): WorkoutLog[] {
  const logs = [makeWorkoutLog({ id: "first", date: FIRST_DAY, ...first })];
  for (let day = 2; day <= lastDay; day++) logs.push(steadyLog(addDays(FIRST_DAY, day - 1)));
  return logs;
}

describe("applyLoadDynamics — the first logged day does not dominate the baseline (C11)", () => {
  it("does not call a steady athlete undertrained because their first session was long", () => {
    // 3 h at RPE 8 (338 UTSS), then 79 UTSS a day. The seeded EWMAs read 0.47
    // on day 14 and were still "undertraining" on day 28.
    const zones = gatedZones(firstSessionThenSteady({ duration: minutes(180), rpe: 8 }, 28), 28);
    expect(zones).toHaveLength(15);
    for (const { date, zone } of zones) expect(zone, date).toBe("sweet_spot");
  });

  it("does not put a steady athlete in yellow because their first session was short", () => {
    // 15 min at RPE 3 (12 UTSS), then 79 UTSS a day. The seeded EWMAs read 1.48
    // ("yellow") when the gate opened.
    const zones = gatedZones(firstSessionThenSteady({ duration: minutes(15), rpe: 3 }, 28), 28);
    for (const { date, zone } of zones) expect(zone, date).toBe("sweet_spot");
  });

  it("reads a four-day-a-week athlete as steady, not undertrained", () => {
    // Seeding with a training day overstated the daily mean of anyone who takes
    // rest days, so this pattern dipped to 0.70 ("undertraining") every week.
    const trainingDays = new Set([0, 2, 4, 5]);
    const logs: WorkoutLog[] = [];
    for (let offset = 0; offset < 42; offset++) {
      if (trainingDays.has(offset % 7)) logs.push(steadyLog(addDays(FIRST_DAY, offset)));
    }
    const zones = gatedZones(logs, 42);
    for (const { date, zone } of zones) expect(zone, date).toBe("sweet_spot");
  });

  it("keeps the 14-day gate: no ratio or Form before it", () => {
    const logs = firstSessionThenSteady({ duration: minutes(60), rpe: 6 }, 13);
    const { dailyLoads } = calculateTrainingLoad(logs, [], [], {
      currentDate: addDays(FIRST_DAY, 12),
    });
    const history = dailyLoads.filter((d) => d.date >= FIRST_DAY);
    expect(history).toHaveLength(13);
    for (const day of history) {
      expect(day.acwr, day.date).toBeNull();
      expect(day.tsb, day.date).toBeNull();
      expect(day.zone, day.date).toBe("insufficient_data");
      // The EWMAs themselves are reported from the first day, already on the
      // athlete's real scale rather than ramping up from zero.
      expect(day.chronicEwma, day.date).toBe(79.2);
    }
  });
});

/** `weeks` identical weeks of steady days from FIRST_DAY, training on `offsets` of each. */
function steadyWeeks(offsets: readonly number[], weeks: number): WorkoutLog[] {
  return Array.from({ length: weeks }, (_, week) =>
    offsets.map((offset) => steadyLog(addDays(FIRST_DAY, week * 7 + offset))),
  ).flat();
}

describe("resolveAcwrZone: the normal weekly rhythm is not undertraining", () => {
  // The rest days of an ordinary week used to sink the ratio on their own: five
  // days in a row then two off closed at 0.75, three days a week at 0.77.
  it.each([
    { name: "five days then two off", offsets: [0, 1, 2, 3, 4] },
    { name: "three days a week", offsets: [0, 2, 4] },
    { name: "two days a week", offsets: [1, 4] },
  ])("$name reads as steady every day", ({ offsets }) => {
    const days = 12 * 7;
    const zones = gatedZones(steadyWeeks(offsets, 12), days);
    expect(zones).toHaveLength(days - 13);
    expect(zones.filter(({ zone }) => zone === "undertraining")).toEqual([]);
  });

  it("still flags a missed week, and a week well under the usual one", () => {
    const steady = steadyWeeks([0, 1, 2, 3, 4], 8);
    const start = 8 * 7;
    expect(gatedZones(steady, start + 7).at(-1)?.zone).toBe("undertraining");
    const light = [0, 2].map((offset) => steadyLog(addDays(FIRST_DAY, start + offset)));
    expect(gatedZones([...steady, ...light], start + 7).at(-1)?.zone).toBe("undertraining");
  });

  it("does not wait for the week before flagging a spike", () => {
    const spike = makeWorkoutLog({
      id: "spike",
      date: addDays(FIRST_DAY, 56),
      duration: minutes(180),
      rpe: 9,
    });
    expect(gatedZones([...steadyWeeks([0, 1, 2, 3, 4], 8), spike], 57).at(-1)?.zone).toBe("danger");
  });
});

describe("the overview before today's session is logged", () => {
  const logs = steadyWeeks([0, 1, 2, 3, 4], 8);
  const at = (day: number, extra: WorkoutLog[] = []) =>
    calculateTrainingLoad([...logs, ...extra], [], [], {
      currentDate: addDays(FIRST_DAY, day),
    }).overview;
  const state = ({ acwr, zone, tsb, monotony, strain, acuteAvg }: ReturnType<typeof at>) => ({
    acwr,
    zone,
    tsb,
    monotony,
    strain,
    acuteAvg,
  });

  it("holds yesterday's closing values: today is not a rest day yet", () => {
    // Day 57 is the first of a new week; day 56 closed the last one.
    const morning = at(56);
    const lastNight = calculateTrainingLoad(logs, [], [], {
      currentDate: addDays(FIRST_DAY, 55),
    }).dailyLoads.at(-1);
    expect(morning).toMatchObject({ currentUtss: 0, acwr: lastNight?.acwr, tsb: lastNight?.tsb });
    // The chart ends where the card above it stands.
    expect(morning.trend.at(-1)).toMatchObject({ utss: 0, acwr: morning.acwr, tsb: morning.tsb });
  });

  it("moves to today as soon as something is logged", () => {
    const today = steadyLog(addDays(FIRST_DAY, 56));
    const evening = at(56, [today]);
    expect(evening.currentUtss).toBe(79.2);
    expect(evening.acwr).toBeGreaterThan(at(56).acwr ?? 0);
    // Next morning still reads it.
    expect(state(at(57, [today]))).toEqual(state(evening));
  });
});
