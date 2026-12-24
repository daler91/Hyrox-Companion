import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { selectMock } = vi.hoisted(() => ({ selectMock: vi.fn() }));

vi.mock("../../db", () => ({
  db: { select: selectMock },
}));

import { AnalyticsStorage } from "../analytics";
import { makeQueryBuilderMock } from "./queryBuilderMock";

/**
 * The previous-period log read behind the training overview. The point of the
 * method is what it does NOT read, so the projection and the WHERE are pinned.
 */
describe("AnalyticsStorage.getPeriodStatsLogs", () => {
  const storage = new AnalyticsStorage();
  let query: ReturnType<typeof makeQueryBuilderMock>;

  beforeEach(() => {
    selectMock.mockReset();
    query = makeQueryBuilderMock(["from", "where", "orderBy", "limit"]);
    query.queue([]);
    selectMock.mockReturnValueOnce(query);
  });

  it("selects only the columns the previous-period stats read", async () => {
    await storage.getPeriodStatsLogs("user-1", "2025-11-03", "2026-01-31");

    expect(new Set(Object.keys(selectMock.mock.calls[0][0] as object))).toEqual(
      new Set(["date", "focus", "duration", "rpe", "compliancePct", "planDayId"]),
    );
  });

  it("keeps the athlete's training sessions inside the window", async () => {
    await storage.getPeriodStatsLogs("user-1", "2025-11-03", "2026-01-31");

    const { sql, params } = new PgDialect().sqlToQuery(query.where.mock.calls[0][0] as SQL);
    expect(sql).toContain('"workout_logs"."user_id" = $');
    expect(sql).toContain('"workout_logs"."counts_as_training" = $');
    expect(sql).toContain('"workout_logs"."date" >= $');
    expect(sql).toContain('"workout_logs"."date" <= $');
    expect(params).toEqual(["user-1", true, "2025-11-03", "2026-01-31"]);
  });
});
