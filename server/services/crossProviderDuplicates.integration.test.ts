import { workoutLogs } from "@shared/schema";
import { minutes } from "@shared/units";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { db } from "../db";
import { resetIntegrationDb, seedUser, seedWorkoutLog } from "../storage/__tests__/integrationDb";
import {
  dropRecordingsKeptFromHealthConnect,
  type IncomingRecording,
  supersedeHealthConnectRecordings,
} from "./crossProviderDuplicates";

/**
 * A run on the phone's Health Connect and on Strava, against real Postgres.
 * Rated by the athlete, the Health Connect import rightly stayed, and Strava's
 * recording came in beside it: one run, counted as two sessions and twice its
 * minutes. Each of these runs has to end up counted once, on one side or the
 * other.
 */
describe("a session on both Health Connect and Strava (real Postgres)", () => {
  const ALICE = "both-stores-alice";
  const DATE = "2026-09-08";

  const startAt = (hour: number) => new Date(`${DATE}T${String(hour).padStart(2, "0")}:00:00Z`);

  async function seedImport(hour: number, rpe: number | null) {
    return await seedWorkoutLog(ALICE, DATE, {
      source: "health_connect",
      healthConnectId: `hc-${hour}`,
      focus: "Run",
      mainWorkout: "10 km",
      duration: minutes(50),
      startedAt: startAt(hour),
      rpe,
    });
  }

  function strava(hour: number): IncomingRecording {
    return {
      date: DATE,
      timing: { startMs: startAt(hour).getTime(), movingTimeSec: 50 * 60 + 20, sportType: "Run" },
    };
  }

  beforeEach(async () => {
    await resetIntegrationDb();
    await seedUser(ALICE);
  });

  afterAll(async () => {
    await resetIntegrationDb();
  });

  it("keeps the import the athlete rated and leaves the recording out, or the other way round", async () => {
    const rated = await seedImport(6, 7);
    await seedImport(18, null);
    const recordings = [strava(6), strava(18), strava(12)];

    const { kept } = await dropRecordingsKeptFromHealthConnect(ALICE, recordings, (item) => item);
    const binned = await supersedeHealthConnectRecordings(ALICE, kept);

    expect(kept).toEqual([strava(18), strava(12)]);
    expect(binned).toBe(1);
    const left = await db.select().from(workoutLogs).where(eq(workoutLogs.userId, ALICE));
    expect(left.map((log) => log.id)).toEqual([rated.id]);
  });
});
