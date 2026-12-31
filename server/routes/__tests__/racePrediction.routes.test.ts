import type express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getTrainingAnchor, regenerateAndStoreRacePrediction } from "../../services/analyticsPersistence";
import { storage } from "../../storage";
import analyticsRouter from "../analytics";
import { createTestApp, resetRouteTestState } from "./testUtils";

vi.mock("../../clerkAuth", async () => (await import("./testUtils")).mockClerkAuthModule());

vi.mock("../../types", async () => (await import("./testUtils")).mockTypesModule());

vi.mock("../../db", () => ({ db: { execute: vi.fn() } }));

vi.mock("../../storage", () => ({
  storage: {
    analyticsResults: { get: vi.fn() },
    workouts: { listWorkoutLogs: vi.fn().mockResolvedValue([]) },
    analytics: {},
    users: { getUser: vi.fn() },
  },
}));

// Mock the persistence service so the route test never loads the AI/db chain and
// we can assert whether a fresh regeneration was triggered. computeStale uses
// the real (pure) implementation.
vi.mock("../../services/analyticsPersistence", async () => {
  const staleness = await vi.importActual<typeof import("../../services/analyticsStaleness")>(
    "../../services/analyticsStaleness",
  );
  return {
    computeStale: staleness.computeStale,
    getTrainingAnchor: vi.fn().mockResolvedValue({ latestDate: null, entryCount: 0 }),
    regenerateAndStoreRacePrediction: vi.fn(),
  };
});

// Minimal but shape-valid stored prediction payload.
const STORED_PAYLOAD = {
  totalFinishSeconds: 4200,
  segments: [],
  transitionSeconds: 300,
  aiUsed: false,
  overallConfidence: "medium",
  narrative: null,
  division: "open",
  gender: null,
  genderAssumed: true,
  ageGroup: null,
  ageGroupAssumed: true,
  percentile: null,
  dataCompleteness: { stationsWithData: 4, totalStations: 8, hasRunData: true },
  generatedAt: "2026-06-01T00:00:00.000Z",
};

describe("GET /api/v1/race-prediction (stored-first)", () => {
  let app: express.Express;

  beforeEach(async () => {
    vi.clearAllMocks();
    await resetRouteTestState();
    app = createTestApp(analyticsRouter);
  });

  it("returns the stored prediction (flagged stale) without regenerating", async () => {
    vi.mocked(storage.analyticsResults.get).mockResolvedValue({ // NOSONAR partial mock of the full AnalyticsResult row; only these fields are read here
      payload: STORED_PAYLOAD,
      generatedAt: new Date("2026-06-01T00:00:00.000Z"),
      lastWorkoutDateAtGeneration: "2026-06-01",
      entryCountAtGeneration: 4,
    } as never);
    // Newer date → stale. The count moves with it; either half alone is enough.
    // The prediction reads training logs only, so its anchor does too (PF10).
    vi.mocked(getTrainingAnchor).mockResolvedValue({ latestDate: "2026-06-03", entryCount: 5 });

    const res = await request(app).get("/api/v1/race-prediction");

    expect(res.status).toBe(200);
    expect(res.body.totalFinishSeconds).toBe(4200);
    expect(res.body.stale).toBe(true);
    expect(res.body.generatedAt).toBe("2026-06-01T00:00:00.000Z");
    expect(regenerateAndStoreRacePrediction).not.toHaveBeenCalled();
  });

  it("never regenerates a stored prediction, whatever the query says", async () => {
    // `?refresh=1` used to. An image in the coach's reply is enough to fire a
    // GET, with no CSRF token and no tap, so nothing in one may spend AI budget
    // or replace what is stored.
    vi.mocked(storage.analyticsResults.get).mockResolvedValue({ // NOSONAR partial mock of the full AnalyticsResult row; only these fields are read here
      payload: STORED_PAYLOAD,
      generatedAt: new Date("2026-06-01T00:00:00.000Z"),
      lastWorkoutDateAtGeneration: null,
      entryCountAtGeneration: 0,
    } as never);

    const res = await request(app).get("/api/v1/race-prediction?refresh=1");

    expect(res.status).toBe(200);
    expect(res.body.totalFinishSeconds).toBe(4200);
    expect(regenerateAndStoreRacePrediction).not.toHaveBeenCalled();
  });

  it("regenerates when no stored prediction exists yet", async () => {
    vi.mocked(storage.analyticsResults.get).mockResolvedValue(undefined);
    vi.mocked(regenerateAndStoreRacePrediction).mockResolvedValue({ // NOSONAR partial mock of the regeneration result
      ...STORED_PAYLOAD,
      totalFinishSeconds: 4100,
      generatedAt: "2026-06-05T00:00:00.000Z",
    } as never);

    const res = await request(app).get("/api/v1/race-prediction");

    expect(res.status).toBe(200);
    expect(res.body.totalFinishSeconds).toBe(4100);
    expect(res.body.stale).toBe(false);
    expect(regenerateAndStoreRacePrediction).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/v1/race-prediction (manual refresh)", () => {
  it("regenerates and persists, never reading the stored row", async () => {
    vi.clearAllMocks();
    await resetRouteTestState();
    vi.mocked(regenerateAndStoreRacePrediction).mockResolvedValue({ // NOSONAR partial mock of the regeneration result
      ...STORED_PAYLOAD,
      totalFinishSeconds: 3900,
      generatedAt: "2026-06-05T00:00:00.000Z",
    } as never);

    const res = await request(createTestApp(analyticsRouter)).post("/api/v1/race-prediction").send({});

    expect(res.status).toBe(200);
    expect(res.body.totalFinishSeconds).toBe(3900);
    expect(res.body.stale).toBe(false);
    expect(regenerateAndStoreRacePrediction).toHaveBeenCalledTimes(1);
    expect(storage.analyticsResults.get).not.toHaveBeenCalled();
  });
});
