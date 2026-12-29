import { describe, expect, it, vi } from "vitest";

import type { DbExecutor } from "../../db";
import { planSlotFor, planSlotForMove } from "../planSlot";

// Week 1's Monday is 2026-08-31, so week 5 runs Mon Sep 28 – Sun Oct 4 and
// week 6 starts Mon Oct 5.
const START = "2026-08-31";

describe("planSlotFor", () => {
  it("gives the week and weekday a date falls in, counted from week 1's Monday", () => {
    expect(planSlotFor(START, 1, "2026-08-31")).toEqual({ weekNumber: 1, dayName: "Monday" });
    expect(planSlotFor(START, 1, "2026-10-03")).toEqual({ weekNumber: 5, dayName: "Saturday" });
    expect(planSlotFor(START, 1, "2026-10-04")).toEqual({ weekNumber: 5, dayName: "Sunday" });
    expect(planSlotFor(START, 1, "2026-10-05")).toEqual({ weekNumber: 6, dayName: "Monday" });
  });

  it("counts from the Monday of the start date's week when the plan starts mid-week", () => {
    expect(planSlotFor("2026-09-02", 1, "2026-08-31")).toEqual({ weekNumber: 1, dayName: "Monday" });
    expect(planSlotFor("2026-09-02", 1, "2026-09-07")).toEqual({ weekNumber: 2, dayName: "Monday" });
  });

  it("keeps a plan's own numbering when its weeks don't start at 1", () => {
    expect(planSlotFor(START, 3, "2026-09-10")).toEqual({ weekNumber: 4, dayName: "Thursday" });
  });

  it("puts a date before week 1 in the first week", () => {
    expect(planSlotFor(START, 1, "2026-08-20")).toEqual({ weekNumber: 1, dayName: "Thursday" });
  });
});

type PlacedDay = { weekNumber: number | null; scheduledDate: string | null };

/** An executor whose one query answers the plan's start date with each of its days. */
function executorAnswering(startDate: string | null, days: PlacedDay[]) {
  const where = vi.fn().mockResolvedValue(days.map((day) => ({ startDate, ...day })));
  const select = vi.fn(() => ({ from: () => ({ leftJoin: () => ({ where }) }) }));
  return { executor: { select } as unknown as DbExecutor, select };
}

/** A plan with no days: the left join still answers one row, with nothing in it. */
const NO_DAYS: PlacedDay[] = [{ weekNumber: null, scheduledDate: null }];
const WEEK_1: PlacedDay[] = [{ weekNumber: 1, scheduledDate: START }];

describe("planSlotForMove", () => {
  it("reads nothing for a write that sets no date or clears it", async () => {
    const { executor, select } = executorAnswering(START, WEEK_1);

    await expect(planSlotForMove(executor, "plan-1", undefined)).resolves.toBeUndefined();
    await expect(planSlotForMove(executor, "plan-1", null)).resolves.toBeUndefined();
    expect(select).not.toHaveBeenCalled();
  });

  it("leaves the slot alone when the plan has never been scheduled", async () => {
    const unscheduled = executorAnswering(null, [{ weekNumber: 1, scheduledDate: null }]).executor;
    const gone = executorAnswering(null, []).executor;

    await expect(planSlotForMove(unscheduled, "plan-1", "2026-10-05")).resolves.toBeUndefined();
    await expect(planSlotForMove(gone, "plan-1", "2026-10-05")).resolves.toBeUndefined();
  });

  it.each([
    {
      name: "from the plan's start and first week",
      days: WEEK_1,
      to: "2026-10-05",
      slot: { weekNumber: 6, dayName: "Monday" },
    },
    {
      name: "from week 1 when the plan has no days to read a first week from",
      days: NO_DAYS,
      to: "2026-09-07",
      slot: { weekNumber: 2, dayName: "Monday" },
    },
    {
      // Week 1's only session was deleted; the plan still starts on Aug 31.
      name: "in the week it stays in once week 1 has no sessions left",
      days: [
        { weekNumber: 2, scheduledDate: "2026-09-08" },
        { weekNumber: 3, scheduledDate: "2026-09-15" },
      ],
      to: "2026-09-10",
      slot: { weekNumber: 2, dayName: "Thursday" },
    },
    {
      // The same plan scheduled again: schedulePlan starts it at its lowest week.
      name: "in the plan's own numbers when its first week is not week 1",
      days: [
        { weekNumber: 2, scheduledDate: "2026-09-01" },
        { weekNumber: 3, scheduledDate: "2026-09-08" },
      ],
      to: "2026-09-03",
      slot: { weekNumber: 2, dayName: "Thursday" },
    },
    {
      name: "by what most days say when one is filed under the wrong week",
      days: [
        { weekNumber: 3, scheduledDate: "2026-09-08" },
        { weekNumber: 2, scheduledDate: "2026-09-09" },
        { weekNumber: 3, scheduledDate: "2026-09-15" },
      ],
      to: "2026-09-10",
      slot: { weekNumber: 2, dayName: "Thursday" },
    },
    {
      // A day before week 1 counts as the first week, so it says nothing about it.
      name: "without counting a day dated before week 1",
      days: [
        { weekNumber: 1, scheduledDate: "2026-08-10" },
        { weekNumber: 1, scheduledDate: null },
      ],
      to: "2026-09-08",
      slot: { weekNumber: 2, dayName: "Tuesday" },
    },
  ])("files a moved day $name", async ({ days, to, slot }) => {
    const { executor } = executorAnswering(START, days);

    await expect(planSlotForMove(executor, "plan-1", to)).resolves.toEqual(slot);
  });
});
