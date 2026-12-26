import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { selectMock } = vi.hoisted(() => ({ selectMock: vi.fn() }));

vi.mock("../../db", () => ({
  db: { select: selectMock },
}));

import { AnalyticsStorage } from "../analytics";

// getWeeklyStats issues sequential db.select() calls: the logged-session
// totals, the planned/missed/skipped counts by status and wording, the excused-count
// query, and the let-go count — the last two each building a nested EXISTS
// subquery (never awaited on its own — it's handed to `exists()`). Each gets its own thenable "chain" so the test
// can hand back different rows per call without threading one shared mock
// through every .from()/.innerJoin()/.where()/.groupBy().
function chain(resolvedValue: unknown) {
  const promise = Promise.resolve(resolvedValue) as Promise<unknown> & Record<string, unknown>;
  promise.from = vi.fn().mockReturnValue(promise);
  promise.innerJoin = vi.fn().mockReturnValue(promise);
  promise.where = vi.fn().mockReturnValue(promise);
  promise.groupBy = vi.fn().mockReturnValue(promise);
  return promise;
}

describe("AnalyticsStorage.getWeeklyStats", () => {
  const storage = new AnalyticsStorage();

  beforeEach(() => {
    selectMock.mockReset();
  });

  interface DayRow {
    status?: string;
    count: number;
    focus?: string;
    mainWorkout?: string;
  }

  /** Each row as a session, unless it says what kind of day it is. */
  const asSessions = (rows: DayRow[]) => rows.map((row) => ({ focus: "Easy run", mainWorkout: "8 km easy", ...row }));

  function mockQueries({
    logs = [{ completedCount: 0, totalDuration: 0 }],
    days = [] as DayRow[],
    excusedRows = [] as DayRow[],
    letGo = [] as DayRow[],
  } = {}) {
    // Call order: the logs query, the days-by-status query, then the
    // excusedRows query itself — whose own .where() builds a nested EXISTS
    // subquery (a *fifth* db.select() invocation, evaluated as an argument
    // before .where() is called, but never awaited on its own).
    selectMock
      .mockReturnValueOnce(chain(logs))
      .mockReturnValueOnce(chain(asSessions(days)))
      .mockReturnValueOnce(chain(asSessions(excusedRows)))
      .mockReturnValueOnce(chain([])) // nested EXISTS subquery — never awaited directly
      .mockReturnValueOnce(chain(asSessions(letGo)))
      .mockReturnValueOnce(chain([])); // its nested EXISTS subquery
  }

  it("returns the logged sessions and total duration from the workout_logs query", async () => {
    mockQueries({ logs: [{ completedCount: 4, totalDuration: 240 }] });

    const result = await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    expect(result.completedCount).toBe(4);
    expect(result.totalDuration).toBe(240);
  });

  // AI17 (CODEBASE_ANALYSIS_2026-10-03): a retired plan's days from its
  // cutoff on stay `planned` for good; the email counted them as still to do.
  // The real-schema check is retiredPlanWeekCounts.integration.test.ts.
  it("keeps a retired plan's days from its cutoff on out of the plan-day counts", async () => {
    mockQueries();

    await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    const daysQuery = selectMock.mock.results[1]?.value as { where: ReturnType<typeof vi.fn> };
    const rendered = new PgDialect().sqlToQuery(daysQuery.where.mock.calls[0][0] as SQL).sql;
    expect(rendered).toContain('"training_plans"."retired_on" IS NULL');
    expect(rendered).toContain('"plan_days"."scheduled_date" < "training_plans"."retired_on"');
  });

  it("falls back to zero when the week has no logged sessions", async () => {
    mockQueries({ logs: [] });

    const result = await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    expect(result.completedCount).toBe(0);
    expect(result.totalDuration).toBe(0);
  });

  it("buckets the planned/missed/skipped counts by their status", async () => {
    mockQueries({
      days: [
        { status: "planned", count: 2 },
        { status: "missed", count: 1 },
        { status: "skipped", count: 3 },
      ],
    });

    const result = await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    expect(result.plannedCount).toBe(2);
    expect(result.missedCount).toBe(1);
    expect(result.skippedCount).toBe(3);
  });

  it("holds an excused day out of the missed count when the sweep already marked it missed", async () => {
    // The exact case the source comment warns about: a declared absence logged
    // after the sweep ran should not still read as "you missed a session".
    mockQueries({
      days: [
        { status: "missed", count: 2 },
        { status: "planned", count: 1 },
      ],
      excusedRows: [{ status: "missed", count: 2 }],
    });

    const result = await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    expect(result.missedCount).toBe(0);
    expect(result.excusedCount).toBe(2);
  });

  it("holds an excused day out of the planned count when the sweep ran after logging", async () => {
    mockQueries({
      days: [{ status: "planned", count: 3 }],
      excusedRows: [{ status: "planned", count: 1 }],
    });

    const result = await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    expect(result.plannedCount).toBe(2);
    expect(result.excusedCount).toBe(1);
  });

  it("takes days the athlete let go out of the missed count, and counts them on their own", async () => {
    mockQueries({
      days: [
        { status: "missed", count: 3 },
        { status: "completed", count: 2 },
      ],
      letGo: [{ count: 2 }],
    });

    const result = await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    expect(result.missedCount).toBe(1);
    expect(result.letGoCount).toBe(2);
    expect(result.planCompletedCount).toBe(2);
  });

  // A plan stores its rest days as rows, nobody ticks one off, and the sweep
  // marks it missed: five sessions done read "5 of 7", "You missed 2".
  it("counts no rest day, whatever its status", async () => {
    const rest = { focus: "Rest", mainWorkout: "Complete rest or light walk" };
    mockQueries({
      days: [
        { status: "completed", count: 2 },
        { status: "completed", count: 3, focus: "Threshold intervals", mainWorkout: "6x800m" },
        { status: "missed", count: 1, ...rest },
        { status: "planned", count: 1, ...rest },
        { status: "skipped", count: 1, ...rest },
        { status: "completed", count: 1, focus: "Active recovery", mainWorkout: "Easy walk" },
      ],
      excusedRows: [{ status: "missed", count: 1, ...rest }],
      letGo: [{ count: 1, ...rest }],
    });

    const result = await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    expect(result).toMatchObject({
      planCompletedCount: 5,
      missedCount: 0,
      plannedCount: 0,
      skippedCount: 0,
      excusedCount: 0,
      letGoCount: 0,
    });
  });

  it("adds up the days of one status that are worded differently", async () => {
    mockQueries({
      days: [
        { status: "missed", count: 1 },
        { status: "missed", count: 1, focus: "Long run", mainWorkout: "18 km" },
      ],
    });

    const result = await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    expect(result.missedCount).toBe(2);
  });

  it("sums excusedCount across both missed and planned excused rows", async () => {
    mockQueries({
      days: [
        { status: "missed", count: 2 },
        { status: "planned", count: 3 },
      ],
      excusedRows: [
        { status: "missed", count: 1 },
        { status: "planned", count: 1 },
      ],
    });

    const result = await storage.getWeeklyStats("user-1", "2026-06-08", "2026-06-14");

    expect(result.excusedCount).toBe(2);
    expect(result.missedCount).toBe(1);
    expect(result.plannedCount).toBe(2);
  });
});
