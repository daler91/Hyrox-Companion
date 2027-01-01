import type { GarminConnect as GarminConnectType } from "@flow-js/garmin-connect";
import express from "express";
import { MemoryStore } from "express-rate-limit";
import request from "supertest";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RATE_LIMIT_WINDOW_15M_MS } from "./constants";
import { __testing, registerGarminRoutes } from "./garmin";
import { createTestApp } from "./routes/__tests__/testUtils";
import { clearRateLimitBuckets } from "./routeUtils";

/**
 * The limits on Garmin sign-ins that don't stop at one athlete. Every sign-in
 * leaves from the server's own address with a password the caller typed, so a
 * per-athlete limit alone let several accounts test many passwords on one
 * Garmin login, or one password on many.
 */

// The signed-in athlete is whoever the request names, so one test can be many.
const ATHLETE_HEADER = "x-test-user";

vi.mock("./clerkUserId", () => ({
  getClerkUserId: (req: express.Request) => req.get("x-test-user"),
}));
vi.mock("./types", () => ({ getUserId: (req: express.Request) => req.get("x-test-user") }));
vi.mock("./clerkAuth", () => ({
  isAuthenticated: (_req: express.Request, _res: express.Response, next: () => void) => {
    next();
  },
}));
vi.mock("./middleware/idempotency", () => ({
  idempotencyMiddleware: (_req: express.Request, _res: express.Response, next: () => void) => {
    next();
    return Promise.resolve();
  },
}));
// Each refused sign-in logs a warning; a few hundred would bury the test output.
vi.mock("./logger", () => {
  const quiet = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: quiet, reqLogger: () => quiet };
});
vi.mock("./storage", () => ({
  storage: {
    users: {
      getGarminConnection: vi.fn(),
      upsertGarminConnection: vi.fn(() => Promise.resolve()),
    },
  },
}));

const login = vi.fn<(email: string, password: string) => Promise<void>>();

class FakeGarminConnect {
  login = login;
}

let app: express.Express;

function connect(athlete: string, email: string) {
  return request(app)
    .post("/api/v1/garmin/connect")
    .set(ATHLETE_HEADER, athlete)
    .send({ email, password: "a guess" });
}

/** One attempt each from `count` different athletes, all in turn. */
async function connectAsEach(count: number, emailFor: (n: number) => string): Promise<number[]> {
  const statuses: number[] = [];
  for (let n = 0; n < count; n++) {
    const res = await connect(`athlete-${n}`, emailFor(n));
    statuses.push(res.status);
  }
  return statuses;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRateLimitBuckets();
  login.mockRejectedValue(new Error("Request failed: 401 Unauthorized"));
  __testing.setGarminConnectCtor(FakeGarminConnect as unknown as typeof GarminConnectType);
  __testing.garminCircuitBreaker._resetForTests();
  __testing.garminLoginBreaker._resetForTests();
  const router = express.Router();
  registerGarminRoutes(router);
  app = createTestApp(router);
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  __testing.resetGarminConnectCtor();
});

describe("POST /connect limits", () => {
  it("tries one Garmin email ten times a day, however many athletes ask", async () => {
    const statuses = await connectAsEach(10, () => "victim@example.com");
    expect(statuses).toEqual(Array.from({ length: 10 }, () => 401));

    const refused = await connect("athlete-10", "victim@example.com");

    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe("RATE_LIMITED");
    expect(refused.body.error).toMatch(/this Garmin account.*tomorrow/);
    expect(refused.headers["retry-after"]).toBe("86400");
    expect(login).toHaveBeenCalledTimes(10);
  });

  it("doesn't let refused attempts on one Garmin email use up everyone's hour", async () => {
    // Enough to fill the app-wide limit, if the refused ones counted towards it.
    const statuses = await connectAsEach(60, () => "victim@example.com");
    expect(statuses.filter((status) => status === 429)).toHaveLength(50);

    expect((await connect("athlete-60", "other@example.com")).status).toBe(401);
  });

  it("counts a Garmin email the same whatever its letter case or padding", async () => {
    const spellings = ["victim@example.com", "Victim@Example.com", " VICTIM@EXAMPLE.COM "];
    await connectAsEach(10, (n) => spellings[n % spellings.length]);

    expect((await connect("athlete-10", "vIcTiM@example.com")).status).toBe(429);
    expect(login).toHaveBeenCalledTimes(10);
  });

  it("makes 60 sign-ins an hour for the whole app, then asks everyone to wait", async () => {
    const statuses = await connectAsEach(60, (n) => `someone-${n}@example.com`);
    expect(new Set(statuses)).toEqual(new Set([401]));

    const refused = await connect("athlete-60", "newcomer@example.com");

    expect(refused.status).toBe(429);
    expect(refused.body.code).toBe("RATE_LIMITED");
    expect(refused.body.error).toMatch(/Too many people are connecting Garmin/);
    expect(refused.headers["retry-after"]).toBe("3600");
    expect(login).toHaveBeenCalledTimes(60);
  });

  it("lets one athlete try ten times a day, so a few accounts can't use up the app's hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-07-19T08:00:00Z").getTime();
    const statuses: number[] = [];
    for (let n = 0; n < 11; n++) {
      // Past the 15-minute limit's window after every fifth try.
      vi.setSystemTime(start + Math.floor(n / 5) * (RATE_LIMIT_WINDOW_15M_MS + 1_000));
      const res = await connect("athlete-0", `someone-${n}@example.com`);
      statuses.push(res.status);
      if (n === 10) {
        expect(res.body.error).toMatch(/10 times today.*tomorrow/);
        expect(res.headers["retry-after"]).toBe("86400");
      }
    }

    expect(statuses).toEqual([...Array.from({ length: 10 }, () => 401), 429]);
    expect(login).toHaveBeenCalledTimes(10);
  });

  it.each([
    ["every Garmin call is", __testing.garminCircuitBreaker],
    ["only logins are", __testing.garminLoginBreaker],
  ])("doesn't count an attempt that was refused because %s paused", async (_label, breaker) => {
    breaker.trip("returned 429");
    const paused = await connectAsEach(10, () => "victim@example.com");
    expect(new Set(paused)).toEqual(new Set([503]));

    breaker._resetForTests();

    expect((await connect("athlete-10", "victim@example.com")).status).toBe(401);
  });

  it("keeps syncing available once the app's sign-ins are used up", async () => {
    await connectAsEach(60, (n) => `someone-${n}@example.com`);

    const sync = await request(app).post("/api/v1/garmin/sync").set(ATHLETE_HEADER, "athlete-0");

    // Not connected in this fixture; what matters is that no limit refused it.
    expect(sync.status).toBe(404);
  });

  it("gives the counter a digest of the Garmin email, never the address", async () => {
    const increment = vi.spyOn(MemoryStore.prototype, "increment");

    await connect("athlete-0", "victim@example.com");

    const keys = increment.mock.calls.map(([key]) => key);
    increment.mockRestore();
    expect(keys).toContainEqual(
      expect.stringMatching(/^garmin-account:\d+:\d+:shared:[0-9a-f]{64}$/),
    );
    expect(keys.join(" ")).not.toMatch(/victim|@/);
  });

  it("doesn't show a caller how much everyone else has used", async () => {
    await connectAsEach(3, () => "victim@example.com");

    const res = await connect("athlete-3", "victim@example.com");

    // The caller's own allowance: first try of ten.
    expect(res.headers["ratelimit-limit"]).toBe("10");
    expect(res.headers["ratelimit-remaining"]).toBe("9");
  });
});
