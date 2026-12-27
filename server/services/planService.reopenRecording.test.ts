import { workoutLogs } from "@shared/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createMockPlanDay } from "../../test/factories";
import type { db } from "../db";
import { releaseStravaActivityInTx } from "./deviceActivityLink";
import { updatePlanDayStatus } from "./planService";

/**
 * Reopening a day with a log on it that IS a device's recording, put there with
 * the plan-day picker. Folded like the athlete's own log, it was deleted for
 * good and its "10.1 km, 49m" replaced the intervals the day prescribes. Run
 * against real Postgres in deviceLinkSession.integration.test.ts.
 */

const DAY_ID = "day-1";
const USER_ID = "user-1";

const { transactionMock } = vi.hoisted(() => ({ transactionMock: vi.fn<typeof db.transaction>() }));
vi.mock("../db", () => ({ db: { transaction: transactionMock } }));
vi.mock("../storage", () => ({ storage: { plans: {}, users: { getUser: vi.fn() } } }));
vi.mock("../storage/planSlot", () => ({ planSlotForMove: vi.fn().mockResolvedValue({}) }));
vi.mock("./planDayMoves", () => ({ recordPlanDayMove: vi.fn() }));
vi.mock("./autoCoachQueue", () => ({
  enqueueAutoCoachInBackground: vi.fn(),
  enqueueCoachAfterPlanDayMove: vi.fn(),
  enqueueMissedSessionCoachInBackground: vi.fn(),
}));
vi.mock("./analyticsRouteCache", () => ({ invalidateAnalyticsCachesForUser: vi.fn() }));
vi.mock("./deviceActivityLink", () => ({
  releaseStravaActivityInTx: vi.fn(),
  stripStravaActivityLabel: vi.fn(),
}));

const RECORDING = {
  id: "log-import",
  focus: "running",
  mainWorkout: "10.1 km, 49m",
  accessory: null,
  notes: null,
};
const OWN_LOG = {
  id: "log-own",
  focus: "Intervals",
  mainWorkout: "6 km @ 4:20/km",
  accessory: null,
  notes: "Windy",
};

/** A tx for reopening a completed day with `logs` on it, newest first, none holding any set. */
function arrangeReopen(logs: Record<string, unknown>[]) {
  const day = {
    planId: "plan-1",
    status: "completed",
    scheduledDate: "2026-10-01",
    recovery: null,
  };
  const selects = [
    {
      from: () => ({ innerJoin: () => ({ where: () => ({ for: () => Promise.resolve([day]) }) }) }),
    },
    { from: () => ({ where: () => ({ orderBy: () => Promise.resolve(logs) }) }) },
    { from: () => ({ where: () => ({ orderBy: () => Promise.resolve([]) }) }) },
  ];
  const updates: { table: unknown; patch: Record<string, unknown> }[] = [];
  const tx = {
    select: vi.fn(() => selects.shift()),
    delete: vi.fn(() => ({ where: () => Promise.resolve() })),
    insert: vi.fn(() => ({ values: () => Promise.resolve() })),
    update: vi.fn((table: unknown) => ({
      set: (patch: Record<string, unknown>) => {
        updates.push({ table, patch });
        const returning = () => Promise.resolve([createMockPlanDay({ id: DAY_ID })]);
        return { where: () => ({ returning }) };
      },
    })),
  };
  transactionMock.mockImplementation((callback) =>
    Promise.resolve(callback(tx as unknown as Parameters<Parameters<typeof db.transaction>[0]>[0])),
  );
  return { tx, updates };
}

const reopen = () => updatePlanDayStatus(DAY_ID, { status: "planned" }, USER_ID);

describe("reopening a day a recording was attached to", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["a Garmin import", { garminActivityId: "garmin-1" }],
    ["a Health Connect import", { healthConnectId: "hc-1" }],
    [
      "a Strava import nothing was merged into",
      { stravaActivityId: "9001", deviceLinkSource: null },
    ],
  ])("takes %s off the day, and leaves it and the day's session alone", async (_name, ids) => {
    const { tx, updates } = arrangeReopen([{ ...RECORDING, ...ids }]);

    await reopen();

    expect(tx.delete).not.toHaveBeenCalled();
    expect(releaseStravaActivityInTx).not.toHaveBeenCalled();
    expect(updates[0].table).toBe(workoutLogs);
    // Off the day, it has no prescription to have complied with either.
    expect(updates[0].patch).toMatchObject({ planDayId: null, planId: null, compliancePct: null });
    // The status alone: no text of the recording's.
    expect(updates[1].patch).toEqual({ status: "planned", skipReason: null });
  });

  it("folds the athlete's own log when a newer recording is on the day too", async () => {
    const { updates } = arrangeReopen([{ ...RECORDING, garminActivityId: "garmin-1" }, OWN_LOG]);

    await reopen();

    expect(updates[0].patch).toMatchObject({ planDayId: null, planId: null });
    expect(updates[1].patch).toMatchObject({
      focus: "Intervals",
      mainWorkout: "6 km @ 4:20/km",
      notes: "Windy",
    });
  });
});
