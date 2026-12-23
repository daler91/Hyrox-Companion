import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { selectMock } = vi.hoisted(() => ({ selectMock: vi.fn() }));

vi.mock("../../db", () => ({
  db: { select: selectMock },
}));

import { AnalyticsStorage } from "../analytics";
import { makeQueryBuilderMock } from "./queryBuilderMock";

const dialect = new PgDialect();

/** A query that answers each builder step with itself and resolves to `rows`. */
function chain(rows: unknown) {
  const query = makeQueryBuilderMock(["from", "where", "orderBy", "limit"]);
  query.queue(rows);
  return query;
}

/**
 * The log read behind the home summary card. The point of the method is what
 * it does NOT read, so the projection and the WHERE are pinned.
 */
describe("AnalyticsStorage.getTrainingSummaryLogs", () => {
  const storage = new AnalyticsStorage();

  beforeEach(() => {
    selectMock.mockReset();
  });

  it("selects only id, date and focus, not the whole workout row", async () => {
    const rows = [{ id: "w1", date: "2026-05-20", focus: "Run" }];
    selectMock.mockReturnValueOnce(chain(rows));

    await expect(storage.getTrainingSummaryLogs("user-1", "2025-11-21", "2026-05-20")).resolves.toEqual(rows);

    expect(Object.keys(selectMock.mock.calls[0][0] as object).sort()).toEqual(["date", "focus", "id"]);
  });

  it("keeps the athlete's training sessions inside the window", async () => {
    const query = chain([]);
    selectMock.mockReturnValueOnce(query);

    await storage.getTrainingSummaryLogs("user-1", "2025-11-21", "2026-05-20");

    const { sql, params } = dialect.sqlToQuery(query.where.mock.calls[0][0] as SQL);
    expect(sql).toContain('"workout_logs"."user_id" = $');
    expect(sql).toContain('"workout_logs"."date" >= $');
    expect(sql).toContain('"workout_logs"."date" <= $');
    expect(sql).toContain('"workout_logs"."counts_as_training" = $');
    expect(params).toEqual(["user-1", "2025-11-21", "2026-05-20", true]);
  });
});
