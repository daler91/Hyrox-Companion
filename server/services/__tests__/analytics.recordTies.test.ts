/**
 * A record belongs to the day it was first set. The sets arrive newest first,
 * so repeating a best used to move its date to the last repeat, and an athlete
 * doing the same session every week was told of the same "New PRs" every week.
 */

import { minutes } from "@shared/units";
import { describe, expect, it } from "vitest";

import type { SlimLoggedExerciseSet } from "../../storage/shared";
import { calculatePersonalRecords, countPersonalRecordsInRange } from "../analyticsService";

const FIRST = "2026-01-05";
const LAST = "2026-02-09";
/** Newest first, as the query returns them. */
const DATES = [LAST, "2026-01-19", FIRST];

function makeSet(date: string, overrides: Partial<SlimLoggedExerciseSet>): SlimLoggedExerciseSet {
  return {
    exerciseName: "back_squat",
    category: "strength",
    date,
    workoutLogId: `log-${date}`,
    customLabel: null,
    reps: null,
    weight: null,
    distance: null,
    time: null,
    weightUnit: null,
    distanceUnit: null,
    ...overrides,
  };
}

const session = (date: string): SlimLoggedExerciseSet[] => [
  makeSet(date, { reps: 5, weight: 100 }),
  makeSet(date, { exerciseName: "sled_push", category: "functional", distance: 50 }),
  makeSet(date, { exerciseName: "skierg", category: "functional", distance: 1000, time: minutes(4) }),
  makeSet(date, { exerciseName: "plank", category: "functional", time: minutes(2) }),
];

describe("a best that is repeated keeps the day it was first set", () => {
  const first = { date: FIRST, workoutLogId: `log-${FIRST}` };

  it.each([
    ["newest first", DATES],
    ["oldest first", [...DATES].reverse()],
  ])("for every metric, whatever order the sets come in (%s)", (_order, dates) => {
    const prs = calculatePersonalRecords(dates.flatMap(session));
    expect(prs.back_squat.maxWeight).toMatchObject({ value: 100, ...first });
    expect(prs.back_squat.estimated1RM).toMatchObject(first);
    expect(prs.sled_push.maxDistance).toMatchObject({ value: 50, ...first });
    expect(prs.skierg.bestTime).toMatchObject({ value: 4, ...first });
    expect(prs.plank.bestTime).toMatchObject({ value: 2, ...first });
  });

  it("gives the weekly email no new PRs for the week it was repeated", () => {
    const prs = calculatePersonalRecords(DATES.flatMap(session));
    expect(countPersonalRecordsInRange(prs, LAST, "2026-02-15")).toBe(0);
  });

  it("still dates a better result to the day it was set", () => {
    const better = makeSet(LAST, { reps: 5, weight: 102.5 });
    const prs = calculatePersonalRecords([better, ...DATES.slice(1).flatMap(session)]);
    expect(prs.back_squat.maxWeight).toMatchObject({ value: 102.5, date: LAST });
    expect(prs.back_squat.estimated1RM?.date).toBe(LAST);
    expect(countPersonalRecordsInRange(prs, LAST, "2026-02-15")).toBe(2);
  });
});
