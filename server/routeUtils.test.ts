import type { NextFunction,Request, Response } from "express";
import { afterEach,beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Mock express-rate-limit with a lightweight, synchronous in-process store.
// This lets us test that our rateLimiter() wrapper correctly:
//   - forwards per-user keys (namespaced by category)
//   - returns 429 + Retry-After when the limit is exceeded
//   - bypasses when no identifier is present
//   - isolates limits across categories and users
// ---------------------------------------------------------------------------
vi.mock("express-rate-limit", () => {
  const store = new Map<string, { count: number; resetAt: number }>();

  interface RateLimitOptions {
    windowMs?: number;
    max?: number;
    keyGenerator?: (req: Record<string, unknown>) => string;
    skip?: (req: Record<string, unknown>) => boolean;
    handler?: (req: Record<string, unknown>, res: Record<string, unknown>) => void;
  }

  const mockRateLimit = vi.fn((opts: RateLimitOptions) => {
    const windowMs = opts.windowMs ?? 60000;
    const max = opts.max ?? 1;
    const keyGen = opts.keyGenerator;
    const skip = opts.skip;
    const handler = opts.handler;

    return (req: Record<string, unknown>, res: Record<string, unknown>, next: NextFunction) => {
      if (skip?.(req)) return next();

      const key = keyGen ? keyGen(req) : req.ip ?? "";
      if (!key) return next();

      const now = Date.now();
      const bucket = store.get(key);

      if (!bucket || now >= bucket.resetAt) {
        store.set(key, { count: 1, resetAt: now + windowMs });
        return next();
      }

      if (bucket.count >= max) {
        const retryAfterSec = Math.ceil((bucket.resetAt - now) / 1000);
        res.setHeader("Retry-After", String(retryAfterSec));
        if (handler) {
          handler(req, res);
        } else {
          res.status(429).json({ error: "Too many requests", code: "RATE_LIMITED" });
        }
        return;
      }

      bucket.count++;
      return next();
    };
  });

  // Expose store reset for beforeEach hooks
  (mockRateLimit as unknown as { __resetStore: () => void }).__resetStore = () => store.clear();

  return { 
    default: mockRateLimit,
    MemoryStore: class { public isMock = true; }
  };
});

// Mirror the real @clerk/express v2 contract: the middleware attaches `req.auth`
// as a FUNCTION and `getAuth()` calls it, throwing when the middleware never ran.
// The fixtures below use that shape so the tests fail if the limiter ever goes
// back to reading `req.auth.userId` as a plain object (which is always
// undefined at runtime and silently downgrades every limit to IP-keyed).
vi.mock("@clerk/express", () => ({
  getAuth: (req: { auth?: unknown }) => {
    if (typeof req.auth !== "function") throw new Error("clerkMiddleware() has not run");
    return (req.auth as () => { userId?: string })();
  },
}));

import rateLimit from "express-rate-limit";

import { calculateStreak, clearRateLimitBuckets, DEFAULT_WINDOW_MS,rateLimiter, validateBody } from "./routeUtils";
import { expandExercisesToSetRows } from "./services/workoutService";

// The athlete's units. Required since audit L4 so no write path can store a
// number without recording what unit it is in.
const SET_ROW_UNITS = { weightUnit: "kg", distanceUnit: "km" };

describe("rateLimiter", () => {
  let req: { auth: () => { userId: string }; ip: string };
  let res: {
    setHeader: ReturnType<typeof vi.fn>;
    status: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
  };
  let next: NextFunction;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));

    // Clear both the limiter cache and the mock store
    clearRateLimitBuckets();
    (rateLimit as unknown as { __resetStore?: () => void }).__resetStore?.();

    req = {
      auth: () => ({ userId: "user123" }),
      ip: "192.168.1.1",
    };

    res = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };

    next = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("calls next() for requests under the limit", () => {
    const middleware = rateLimiter("api", 2, DEFAULT_WINDOW_MS);

    middleware(req, res as Response, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();

    middleware(req, res as Response, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("returns 429 when maxRequests is exceeded", () => {
    const middleware = rateLimiter("api", 2, DEFAULT_WINDOW_MS);

    middleware(req, res as Response, next); // 1st request (ok)
    middleware(req, res as Response, next); // 2nd request (ok)
    middleware(req, res as Response, next); // 3rd request (blocked)

    expect(next).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining("Too many requests") }),
    );
    expect(res.setHeader).toHaveBeenCalledWith("Retry-After", expect.any(String));
  });

  it("resets limit after windowMs passes", () => {
    const middleware = rateLimiter("api", 1, DEFAULT_WINDOW_MS);

    middleware(req, res as Response, next); // 1st request (ok)
    expect(next).toHaveBeenCalledTimes(1);

    middleware(req, res as Response, next); // 2nd request (blocked)
    expect(res.status).toHaveBeenCalledWith(429);

    // Advance time past the window
    vi.advanceTimersByTime(DEFAULT_WINDOW_MS);

    middleware(req, res as Response, next); // 3rd request (ok again)
    expect(next).toHaveBeenCalledTimes(2);
  });

  // 🛡️ Sentinel regression: both users share ONE ip here, so this only passes
  // while the key is derived from the authenticated userId via getAuth(). If the
  // limiter falls back to IP keying, user2's first request is charged to user1's
  // bucket and gets a 429.
  it("distinguishes between different users behind the same IP", () => {
    const middleware = rateLimiter("api", 1, DEFAULT_WINDOW_MS);

    // User 1 requests
    middleware(req, res as Response, next); // 1st request user1 (ok)
    expect(next).toHaveBeenCalledTimes(1);

    // User 2 requests — same req.ip, different authenticated user
    const req2 = { ...req, auth: () => ({ userId: "user456" }) };
    middleware(req2, res as Response, next); // 1st request user2 (ok)
    expect(next).toHaveBeenCalledTimes(2);
    expect(res.status).not.toHaveBeenCalled();

    // User 1 requests again (blocked)
    middleware(req, res as Response, next); // 2nd request user1 (blocked)
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it("uses ip address if userId is missing", () => {
    const middleware = rateLimiter("api", 1, DEFAULT_WINDOW_MS);
    const reqIp = { ip: "10.0.0.1" };

    middleware(reqIp as Request, res as Response, next); // 1st request ip (ok)
    expect(next).toHaveBeenCalledTimes(1);

    middleware(reqIp as Request, res as Response, next); // 2nd request ip (blocked)
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it("calls next() and bypasses rate limiting if neither userId nor ip is present", () => {
    const middleware = rateLimiter("api", 1, DEFAULT_WINDOW_MS);
    const reqEmpty = {};

    middleware(reqEmpty as Request, res as Response, next); // 1st request empty (ok)
    middleware(reqEmpty as Request, res as Response, next); // 2nd request empty (ok)

    expect(next).toHaveBeenCalledTimes(2);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("distinguishes between different categories for the same user", () => {
    const apiLimiter = rateLimiter("api", 1, DEFAULT_WINDOW_MS);
    const authLimiter = rateLimiter("auth", 1, DEFAULT_WINDOW_MS);

    apiLimiter(req, res as Response, next); // 1st api request (ok)
    expect(next).toHaveBeenCalledTimes(1);

    authLimiter(req, res as Response, next); // 1st auth request (ok — different category)
    expect(next).toHaveBeenCalledTimes(2);

    apiLimiter(req, res as Response, next); // 2nd api request (blocked)
    expect(res.status).toHaveBeenCalledWith(429);
  });

  // C5 (CODEBASE_ANALYSIS_2026-10-03): the mocked store is ONE map shared by
  // every limiter, the way production shares rate_limit_buckets. Keyed by
  // category alone, the 120/min limiter's hits counted against the 1/min cap.
  it("keeps two limiters in one category on separate counters", () => {
    const setCellPatch = rateLimiter("workoutSet", 3, DEFAULT_WINDOW_MS);
    const addSet = rateLimiter("workoutSet", 1, DEFAULT_WINDOW_MS);

    setCellPatch(req, res as Response, next);
    setCellPatch(req, res as Response, next);
    addSet(req, res as Response, next); // its own first request

    expect(next).toHaveBeenCalledTimes(3);
    expect(res.status).not.toHaveBeenCalled();

    addSet(req, res as Response, next); // its own second request (blocked)
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it("keeps limiters with the same cap but different windows apart", () => {
    rateLimiter("analytics", 1, DEFAULT_WINDOW_MS)(req, res as Response, next);
    rateLimiter("analytics", 1, DEFAULT_WINDOW_MS * 15)(req, res as Response, next);

    expect(next).toHaveBeenCalledTimes(2);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("still shares one counter between routes with the same category, cap and window", () => {
    rateLimiter("analytics", 1, DEFAULT_WINDOW_MS)(req, res as Response, next);
    rateLimiter("analytics", 1, DEFAULT_WINDOW_MS)(req, res as Response, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it("counts a limiter's reads and writes together (W6 keeps one bucket per limiter)", () => {
    const limiter = rateLimiter("annotations", 1, DEFAULT_WINDOW_MS);

    limiter({ ...req, method: "GET" } as unknown as Request, res as Response, next);
    limiter({ ...req, method: "POST" } as unknown as Request, res as Response, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it("keeps `:user:` and the user's id at the end of the key, which account erasure purges by", () => {
    vi.mocked(rateLimit).mockClear();
    rateLimiter("workoutSet", 60, DEFAULT_WINDOW_MS)(req, res as Response, next);

    const { keyGenerator } = vi.mocked(rateLimit).mock.calls[0][0] as {
      keyGenerator: (r: unknown) => string;
    };
    const key = keyGenerator(req);
    expect(key).toBe(`workoutSet:60:${DEFAULT_WINDOW_MS}:user:user123`);
    expect(key.split(":user:")[1]).toBe("user123");
  });

  describe("with a shared bucket", () => {
    const otherReq = () => ({ ...req, ip: "10.0.0.9", auth: () => ({ userId: "user456" }) });

    it("counts different users together, and differently named buckets apart", () => {
      const limiter = rateLimiter("garmin-account", 2, DEFAULT_WINDOW_MS, {
        sharedBucket: (r) => (r.body as { account: string }).account,
      });
      const attempt = (caller: typeof req, account: string) =>
        limiter({ ...caller, body: { account } } as unknown as Request, res as Response, next);

      attempt(req, "a");
      attempt(otherReq(), "a");
      expect(next).toHaveBeenCalledTimes(2);

      attempt(otherReq(), "a"); // the third on "a", whoever makes it
      expect(next).toHaveBeenCalledTimes(2);
      expect(res.status).toHaveBeenCalledWith(429);

      attempt(req, "b");
      expect(next).toHaveBeenCalledTimes(3);
    });

    it("counts a caller who has neither a user id nor an IP", () => {
      const limiter = rateLimiter("garmin-connect-app", 1, DEFAULT_WINDOW_MS, { sharedBucket: () => "app" });

      limiter({} as Request, res as Response, next);
      limiter({} as Request, res as Response, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(429);
    });

    it("keeps the shared count out of the RateLimit headers, which a per-user limiter sends", () => {
      vi.mocked(rateLimit).mockClear();
      rateLimiter("garmin-connect-app", 1, DEFAULT_WINDOW_MS, { sharedBucket: () => "app" })(req, res as Response, next);
      rateLimiter("api", 1, DEFAULT_WINDOW_MS)(req, res as Response, next);

      const sent = vi
        .mocked(rateLimit)
        .mock.calls.map((c) => (c[0] as { standardHeaders?: boolean }).standardHeaders);
      expect(sent).toEqual([false, true]);
    });
  });

  it("answers with the limiter's own message when it has one", () => {
    const limiter = rateLimiter("garmin-connect-day", 1, DEFAULT_WINDOW_MS, { message: "Please try again tomorrow." });

    limiter(req, res as Response, next);
    limiter(req, res as Response, next);

    expect(res.json).toHaveBeenCalledWith({ error: "Please try again tomorrow.", code: "RATE_LIMITED" });
  });

  it("builds a fail-open limiter for safe-method reads but fail-closed for mutations (W6)", () => {
    vi.mocked(rateLimit).mockClear();
    const limiter = rateLimiter("analytics", 5, DEFAULT_WINDOW_MS);
    limiter({ ...req, method: "GET" } as unknown as Request, res as Response, next); // read → fail-open
    limiter({ ...req, method: "POST" } as unknown as Request, res as Response, next); // mutation → fail-closed

    const passOnStoreError = vi
      .mocked(rateLimit)
      .mock.calls.map((c) => (c[0] as { passOnStoreError?: boolean }).passOnStoreError);
    expect(passOnStoreError).toContain(true); // GET → fail-open
    expect(passOnStoreError).toContain(false); // POST → fail-closed
  });
});



describe("calculateStreak", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Each row: the frozen clock, the completed-day set, and the streak it should
  // produce. The suite freezes time in beforeEach, so every case sets its own.
  it.each([
    { name: "returns 0 for an empty set", now: "2026-01-15T12:00:00Z", dates: [], expected: 0 },
    {
      name: "returns 1 when only today is completed",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-15"],
      expected: 1,
    },
    {
      name: "returns 1 when only yesterday is completed",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-14"],
      expected: 1,
    },
    {
      name: "returns 2 when today and yesterday are completed",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-14", "2026-01-15"],
      expected: 2,
    },
    {
      name: "returns 0 when neither today nor yesterday is completed",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-13"],
      expected: 0,
    },
    {
      name: "stops at gaps (today + 2 days ago = streak of 1)",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-15", "2026-01-13"],
      expected: 1,
    },
    {
      name: "counts long consecutive streaks",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-15", "2026-01-14", "2026-01-13", "2026-01-12", "2026-01-11"],
      expected: 5,
    },
    {
      name: "counts backwards correctly from yesterday",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-14", "2026-01-13", "2026-01-12"],
      expected: 3,
    },
    {
      name: "counts across a leap-year boundary (Feb 29 to Mar 1)",
      now: "2024-03-02T12:00:00Z",
      dates: ["2024-03-02", "2024-03-01", "2024-02-29", "2024-02-28"],
      expected: 4,
    },
    {
      name: "counts across a non-leap-year boundary (Feb 28 to Mar 1)",
      now: "2025-03-02T12:00:00Z",
      dates: ["2025-03-02", "2025-03-01", "2025-02-28", "2025-02-27"],
      expected: 4,
    },
    {
      name: "counts across a year boundary (Dec 31 to Jan 1)",
      now: "2026-01-02T12:00:00Z",
      dates: ["2026-01-02", "2026-01-01", "2025-12-31", "2025-12-30"],
      expected: 4,
    },
    {
      name: "ignores future dates",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-16", "2026-01-15", "2026-01-14"],
      expected: 2,
    },
    {
      name: "returns 0 for a single date far in the past",
      now: "2026-01-15T12:00:00Z",
      dates: ["2025-01-01"],
      expected: 0,
    },
    {
      // Today is the 15th, completed the 15th and 13th — the 14th is missing.
      name: "breaks the streak on a single missing day",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-15", "2026-01-13", "2026-01-12"],
      expected: 1,
    },
    {
      // Completed the 14th, 13th and 11th — the 12th is missing, so the streak
      // runs back from yesterday and stops there.
      name: "counts from yesterday and ignores earlier gaps",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-14", "2026-01-13", "2026-01-11"],
      expected: 2,
    },
    {
      // "2026/01/14" is not the "YYYY-MM-DD" the streak walks back through, so
      // the day after the 15th's hit is missing and the streak stops at 1.
      name: "ignores unrelated string formats or invalid dates safely",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-15", "hello", "2026/01/14", "2026-01-13"],
      expected: 1,
    },
    {
      name: "defaults to UTC when no timezone is supplied (W19 back-compat)",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-15", "2026-01-14"],
      expected: 2,
    },
    {
      name: "maintains streak when run at 11:59 PM",
      now: "2026-01-15T23:59:59.999Z",
      dates: ["2026-01-15", "2026-01-14"],
      expected: 2,
    },
    {
      // If it's the 16th midnight, the 15th was yesterday. Streak should continue.
      name: "calculates correctly when run at 00:00 AM (midnight)",
      now: "2026-01-16T00:00:00.000Z",
      dates: ["2026-01-15", "2026-01-14"],
      expected: 2,
    },
    {
      name: "returns 0 if today is completed but it is the only one and not today or yesterday",
      now: "2026-01-15T12:00:00Z",
      dates: ["2026-01-10", "2026-01-09"],
      expected: 0,
    },
  ])("$name", ({ now, dates, expected }) => {
    vi.setSystemTime(new Date(now));
    expect(calculateStreak(new Set(dates))).toBe(expected);
  });

  it("anchors today/yesterday to the user's timezone (W19)", () => {
    // 23:30 UTC on the 15th is already the 16th in Kiritimati (UTC+14) but still
    // the 15th in UTC. A log dated the 16th must count for the UTC+14 athlete.
    vi.setSystemTime(new Date("2026-01-15T23:30:00Z"));
    const dates = new Set(["2026-01-15", "2026-01-16"]);
    // UTC: the 16th is "tomorrow", so only the 15th counts → streak 1.
    expect(calculateStreak(dates, "UTC")).toBe(1);
    // UTC+14: it is already the 16th locally, so both days count → streak 2.
    expect(calculateStreak(dates, "Pacific/Kiritimati")).toBe(2);
  });
});

describe("expandExercisesToSetRows", () => {
  it("expands exercise with sets array", () => {
    const exercises = [
      {
        exerciseName: "back_squat",
        category: "strength",
        customLabel: null,
        confidence: 95,
        sets: [
          { setNumber: 1, reps: 8, weight: 100 },
          { setNumber: 2, reps: 8, weight: 100 },
        ],
      },
    ];
    const rows = expandExercisesToSetRows(exercises, "workout-1", SET_ROW_UNITS);
    expect(rows).toHaveLength(2);
    expect(rows[0].workoutLogId).toBe("workout-1");
    expect(rows[0].exerciseName).toBe("back_squat");
    expect(rows[0].setNumber).toBe(1);
    expect(rows[0].reps).toBe(8);
    expect(rows[0].weight).toBe(100);
    expect(rows[0].confidence).toBe(95);
    expect(rows[0].sortOrder).toBe(0);
    expect(rows[1].sortOrder).toBe(1);
  });

  it("uses numSets when no sets array is provided", () => {
    const exercises = [
      {
        exerciseName: "bench_press",
        category: "strength",
        numSets: 3,
        reps: 10,
        weight: 60,
      },
    ];
    const rows = expandExercisesToSetRows(exercises, "workout-1", SET_ROW_UNITS);
    expect(rows).toHaveLength(3);
    expect(rows[0].setNumber).toBe(1);
    expect(rows[1].setNumber).toBe(2);
    expect(rows[2].setNumber).toBe(3);
    expect(rows.every((r) => r.reps === 10 && r.weight === 60)).toBe(true);
  });

  it("defaults to 1 set when no sets array and no numSets", () => {
    const exercises = [
      { exerciseName: "pull_up", category: "strength", reps: 10 },
    ];
    const rows = expandExercisesToSetRows(exercises, "workout-1", SET_ROW_UNITS);
    expect(rows).toHaveLength(1);
    expect(rows[0].setNumber).toBe(1);
  });

  it("propagates customLabel", () => {
    const exercises = [
      {
        exerciseName: "custom",
        category: "conditioning",
        customLabel: "Turkish Getup",
        sets: [{ setNumber: 1, reps: 5, weight: 24 }],
      },
    ];
    const rows = expandExercisesToSetRows(exercises, "workout-1", SET_ROW_UNITS);
    expect(rows[0].customLabel).toBe("Turkish Getup");
  });

  it("increments sortOrder across multiple exercises", () => {
    const exercises = [
      {
        exerciseName: "back_squat",
        category: "strength",
        sets: [{ setNumber: 1, reps: 5 }],
      },
      {
        exerciseName: "bench_press",
        category: "strength",
        sets: [
          { setNumber: 1, reps: 8 },
          { setNumber: 2, reps: 8 },
        ],
      },
    ];
    const rows = expandExercisesToSetRows(exercises, "workout-1", SET_ROW_UNITS);
    expect(rows).toHaveLength(3);
    expect(rows[0].sortOrder).toBe(0);
    expect(rows[1].sortOrder).toBe(1);
    expect(rows[2].sortOrder).toBe(2);
  });

  it("returns empty array for exercise with empty sets array", () => {
    const exercises = [
      {
        exerciseName: "back_squat",
        category: "strength",
        sets: [],
      },
    ];
    const rows = expandExercisesToSetRows(exercises, "workout-1", SET_ROW_UNITS);
    expect(rows).toHaveLength(0);
  });

  it("handles null/undefined values with nullish coalescing", () => {
    const exercises = [
      {
        exerciseName: "easy_run",
        category: "running",
        sets: [{ setNumber: 1, time: 30 }],
      },
    ];
    const rows = expandExercisesToSetRows(exercises, "workout-1", SET_ROW_UNITS);
    expect(rows[0].reps).toBeNull();
    expect(rows[0].weight).toBeNull();
    expect(rows[0].distance).toBeNull();
    expect(rows[0].time).toBe(30);
  });
});




describe("validateBody", () => {
  const schema = z.object({
    name: z.string(),
    age: z.number().optional(),
  });

  // Run the middleware over `body` with stubbed req/res/next and hand the
  // stubs back for assertions.
  function runValidateBody(body: Record<string, unknown>) {
    const req = { body } as unknown as import("express").Request;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as import("express").Response;
    const next = vi.fn();

    validateBody(schema)(req, res, next);
    return { req, res, next };
  }

  it("should call next() and update req.body on valid input", () => {
    const { req, next } = runValidateBody({ name: "Test", age: 30 });

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.body).toEqual({ name: "Test", age: 30 });
  });

  it("should strip unknown properties from req.body on valid input", () => {
    const { req, next } = runValidateBody({ name: "Test", unknownProp: true });

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.body).toEqual({ name: "Test" });
  });

  it("should return 400 on invalid input without calling next()", () => {
    const { res, next } = runValidateBody({ age: "not a number" });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        message: expect.stringMatching(/expected string, received undefined/),
        details: expect.objectContaining({ issues: expect.any(Array) }),
      })
    );
  });
});
