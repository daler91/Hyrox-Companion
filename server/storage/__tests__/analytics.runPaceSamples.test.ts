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
 * The run-pace read behind every timeline session estimate. The point of the
 * method is what it does NOT read, so the projection and the WHERE are pinned.
 */
describe("AnalyticsStorage.getRunPaceSamples", () => {
  const storage = new AnalyticsStorage();

  beforeEach(() => {
    selectMock.mockReset();
  });

  it("selects only the four pace columns, not the whole workout row", async () => {
    selectMock.mockReturnValueOnce(chain([]));

    await storage.getRunPaceSamples("user-1", "2026-10-01");

    expect(Object.keys(selectMock.mock.calls[0][0] as object).sort()).toEqual([
      "avgSpeed",
      "distanceMeters",
      "duration",
      "focus",
    ]);
  });

  it("keeps the athlete's runs from the window start onward", async () => {
    const query = chain([]);
    selectMock.mockReturnValueOnce(query);

    await storage.getRunPaceSamples("user-1", "2026-10-01");

    const where = query.where.mock.calls[0][0] as SQL;
    const { sql, params } = dialect.sqlToQuery(where);
    expect(sql).toContain('"workout_logs"."user_id" = $');
    expect(sql).toContain('"workout_logs"."date" >= $');
    expect(sql).toContain('"workout_logs"."focus" ilike $');
    expect(params).toEqual(["user-1", "2026-10-01", "%run%"]);
  });
});
