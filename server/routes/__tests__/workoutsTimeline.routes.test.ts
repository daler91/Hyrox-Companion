import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_TIMELINE_LIMIT, DEFAULT_TIMELINE_PAGE_SIZE } from "../../constants";
import { clearRateLimitBuckets } from "../../routeUtils";
import { storage } from "../../storage";
import { registerWorkoutTimelineRoutes } from "../workouts/workoutsTimeline.routes";
import { createTestApp } from "./testUtils";

vi.mock("../../clerkAuth", async () => (await import("./testUtils")).mockClerkAuthModule());

vi.mock("../../types", async () => (await import("./testUtils")).mockTypesModule());

vi.mock("../../storage", async () =>
  (await import("./testUtils")).mockStorageModule({
    timeline: ["getTimeline", "getTimelinePage"],
    users: ["getUser"],
    analytics: ["getWorkoutLogsByDateRange"],
  }),
);

/** Entries as the route sends them: each with its day kind (withSessionDerivedFields). */
function sent<T extends object>(entries: T[]): Array<T & { dayKind: string }> {
  return entries.map((entry) => ({ ...entry, dayKind: "session" }));
}

describe("GET /api/v1/timeline", () => {
  let app: ReturnType<typeof createTestApp>;
  const mockEntries = [{ id: "entry-1", type: "workout", date: "2024-01-01" }];

  beforeEach(() => {
    vi.clearAllMocks();
    clearRateLimitBuckets();
    const router = express.Router();
    registerWorkoutTimelineRoutes(router);
    app = createTestApp(router);
  });

  describe("cursor pages (P3)", () => {
    beforeEach(() => {
      vi.mocked(storage.timeline.getTimelinePage).mockResolvedValue({ entries: mockEntries, nextCursor: null } as never);
    });

    it.each([
      {
        name: "default page size and no cursor",
        query: "",
        expectedOptions: { planId: undefined, limit: DEFAULT_TIMELINE_PAGE_SIZE, before: undefined },
      },
      {
        name: "explicit planId",
        query: "?planId=test_plan_id",
        expectedOptions: { planId: "test_plan_id", limit: DEFAULT_TIMELINE_PAGE_SIZE, before: undefined },
      },
      {
        name: "an older page requested with before",
        query: "?before=2026-01-15&limit=50",
        expectedOptions: { planId: undefined, limit: 50, before: "2026-01-15" },
      },
      {
        name: "capped limit when exceeding max",
        query: `?limit=${DEFAULT_TIMELINE_LIMIT + 100}`,
        expectedOptions: { planId: undefined, limit: DEFAULT_TIMELINE_LIMIT, before: undefined },
      },
    ])("should return 200 and the page entries for $name", async ({ query, expectedOptions }) => {
      const res = await request(app).get(`/api/v1/timeline${query}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(sent(mockEntries));
      expect(res.headers["x-next-cursor"]).toBeUndefined();
      expect(storage.timeline.getTimelinePage).toHaveBeenCalledWith("test_user_id", expectedOptions);
      expect(storage.timeline.getTimeline).not.toHaveBeenCalled();
    });

    it("surfaces the next cursor as a header and keeps the body a plain array", async () => {
      vi.mocked(storage.timeline.getTimelinePage).mockResolvedValue({ entries: mockEntries, nextCursor: "2025-12-01" } as never);

      const res = await request(app).get("/api/v1/timeline");

      expect(res.status).toBe(200);
      expect(res.body).toEqual(sent(mockEntries));
      expect(res.headers["x-next-cursor"]).toBe("2025-12-01");
    });

    it("should handle storage returning an empty page correctly", async () => {
      vi.mocked(storage.timeline.getTimelinePage).mockResolvedValue({ entries: [], nextCursor: null });
      const res = await request(app).get("/api/v1/timeline");
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });
  });

  describe("legacy offset window", () => {
    it("windows the flat merge with limit/offset and no cursor header", async () => {
      vi.mocked(storage.timeline.getTimeline).mockResolvedValue(mockEntries as never);

      const res = await request(app).get("/api/v1/timeline?limit=10&offset=5");

      expect(res.status).toBe(200);
      expect(res.body).toEqual(sent(mockEntries));
      expect(res.headers["x-next-cursor"]).toBeUndefined();
      expect(storage.timeline.getTimeline).toHaveBeenCalledWith("test_user_id", undefined, 10, 5);
      expect(storage.timeline.getTimelinePage).not.toHaveBeenCalled();
    });
  });

  describe("session estimates", () => {
    it("adds each upcoming planned day's estimated duration and effort", async () => {
      const planned = {
        id: "plan-d1",
        date: "2026-11-20",
        type: "planned",
        status: "planned",
        planDayId: "d1",
        exerciseSets: [{ exerciseName: "recovery_run", plannedDistance: 9000 }],
        structureBlocks: [],
      };
      vi.mocked(storage.timeline.getTimelinePage).mockResolvedValue({ entries: [planned, ...mockEntries], nextCursor: null } as never);
      vi.mocked(storage.users.getUser).mockResolvedValue({ distanceUnit: "km" } as never);
      vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);

      const res = await request(app).get("/api/v1/timeline");

      expect(res.status).toBe(200);
      expect(res.body[0].sessionEstimate).toEqual({ durationMin: expect.any(Number), rpe: expect.any(Number), source: "sets", clamped: false });
      expect(res.body[1]).toEqual(sent(mockEntries)[0]);
      // The estimate and the MAF fields share one user-row read.
      expect(storage.users.getUser).toHaveBeenCalledTimes(1);
    });
  });

  describe("user-row read", () => {
    it("starts the athlete read before the timeline load finishes, not after it", async () => {
      let finishLoad: (value: unknown) => void = () => undefined;
      vi.mocked(storage.timeline).getTimelinePage.mockReturnValueOnce(new Promise((resolve) => { finishLoad = resolve; }) as never);
      vi.mocked(storage.users).getUser.mockResolvedValue({ distanceUnit: "km" } as never);

      const pending = request(app).get("/api/v1/timeline?before=2026-01-15").then((res) => res);
      await vi.waitFor(() => {
        expect(vi.mocked(storage.timeline).getTimelinePage.mock.calls).toHaveLength(1);
      });
      // The read overlaps the timeline queries instead of queueing behind them.
      expect(vi.mocked(storage.users).getUser.mock.calls).toHaveLength(1);

      finishLoad({ entries: mockEntries, nextCursor: null });
      const res = await pending;
      expect(res.status).toBe(200);
      expect(res.body).toEqual(sent(mockEntries));
      expect(vi.mocked(storage.users).getUser.mock.calls).toHaveLength(1);
    });

    it("still fails the request when the athlete read fails", async () => {
      vi.mocked(storage.timeline).getTimelinePage.mockResolvedValue({ entries: mockEntries, nextCursor: null } as never);
      vi.mocked(storage.users).getUser.mockRejectedValueOnce(new Error("users read failed"));

      const res = await request(app).get("/api/v1/timeline");

      expect(res.status).toBe(500);
    });

    it("does not leave the athlete read unhandled when the timeline load fails first", async () => {
      vi.mocked(storage.timeline).getTimelinePage.mockRejectedValue(new Error("Database connection failed"));
      vi.mocked(storage.users).getUser.mockRejectedValueOnce(new Error("users read failed"));
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        const res = await request(app).get("/api/v1/timeline");
        await new Promise((resolve) => setImmediate(resolve));
        expect(res.status).toBe(500);
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });
  });

  describe("coach notes", () => {
    it("splits each entry's notes into the athlete's text and the coach's cues", async () => {
      const logged = { id: "log-w1", date: "2026-11-10", type: "logged", status: "completed", notes: "Felt strong\n[AI Coach] Pacing: ease off" };
      vi.mocked(storage.timeline.getTimelinePage).mockResolvedValue({ entries: [logged, ...mockEntries], nextCursor: null } as never);

      const res = await request(app).get("/api/v1/timeline");

      expect(res.status).toBe(200);
      expect(res.body[0].coachNotes).toEqual({ athleteText: "Felt strong", cues: [{ label: "Pacing", text: "ease off" }] });
      expect(res.body[0].notes).toBe(logged.notes);
      expect(res.body[1]).toEqual(sent(mockEntries)[0]);
    });
  });

  describe("derived fields", () => {
    it("says what each day is, and scores a MAF athlete's run against their ceiling", async () => {
      const rest = { id: "plan-d2", date: "2026-11-09", type: "planned", status: "missed", focus: "Rest", mainWorkout: "Rest", planDayId: "d2" };
      const run = {
        id: "log-w1",
        date: "2026-11-10",
        type: "logged",
        status: "completed",
        focus: "Easy run",
        mainWorkout: "Easy run",
        avgHeartrate: 144,
        avgCadence: 172,
        deviceSportType: "Run",
        exerciseSets: [{ exerciseName: "easy_run" }],
      };
      vi.mocked(storage.timeline.getTimelinePage).mockResolvedValue({ entries: [rest, run], nextCursor: null } as never);
      vi.mocked(storage.users.getUser).mockResolvedValue({ trainingStyleId: "maf_method", mafHr: 140 } as never);

      const res = await request(app).get("/api/v1/timeline");

      expect(res.status).toBe(200);
      expect(res.body[0]).toEqual({ ...rest, dayKind: "rest" });
      expect(res.body[1]).toMatchObject({
        dayKind: "session",
        avgCadenceUnit: "spm",
        mafCompliance: { compliancePct: 76, classification: "over_ceiling", avgOverBy: 4 },
      });
    });
  });

  describe("Error cases", () => {
    it.each([
      { name: "invalid limit", query: "?limit=-5", expectedError: "Invalid limit" },
      { name: "invalid offset", query: "?offset=-5", expectedError: "Invalid offset" },
      { name: "invalid before", query: "?before=yesterday", expectedError: "Invalid before" },
      { name: "a datetime before (dates only)", query: "?before=2026-01-15T00:00:00Z", expectedError: "Invalid before" },
    ])("should return 400 for $name", async ({ query, expectedError }) => {
      const res = await request(app).get(`/api/v1/timeline${query}`);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: expectedError, code: "BAD_REQUEST" });
      expect(storage.timeline.getTimeline).not.toHaveBeenCalled();
      expect(storage.timeline.getTimelinePage).not.toHaveBeenCalled();
    });

    it("should pass error properly if storage throws an error", async () => {
      vi.mocked(storage.timeline.getTimelinePage).mockRejectedValue(new Error("Database connection failed"));

      const res = await request(app).get("/api/v1/timeline");

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Internal Server Error", code: "INTERNAL_SERVER_ERROR" });
    });
  });
});
