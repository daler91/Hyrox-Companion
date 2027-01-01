import { afterEach,describe, expect, it, vi } from "vitest";

import { __testing } from "./garmin";

const { garminCircuitBreaker, garminLoginBreaker, inFlightUsers, GLOBAL_429_COOLDOWN_MS } = __testing;

afterEach(() => {
  garminCircuitBreaker._resetForTests();
  garminLoginBreaker._resetForTests();
  inFlightUsers.clear();
});

describe("garmin safety layers", () => {
  describe("garminCircuitBreaker", () => {
    it("starts closed", () => {
      expect(garminCircuitBreaker.isOpen()).toBe(false);
      expect(garminCircuitBreaker.remainingMs()).toBe(0);
    });

    it("opens for the configured cooldown after trip()", () => {
      garminCircuitBreaker.trip("test");
      expect(garminCircuitBreaker.isOpen()).toBe(true);
      expect(garminCircuitBreaker.remainingMs()).toBeGreaterThan(0);
      // Use a generous tolerance to avoid flakes — we just want to confirm
      // the cooldown is in the right ballpark, not exact-ms accuracy.
      expect(garminCircuitBreaker.remainingMs()).toBeLessThanOrEqual(GLOBAL_429_COOLDOWN_MS);
      expect(garminCircuitBreaker.remainingMs()).toBeGreaterThan(GLOBAL_429_COOLDOWN_MS - 5_000);
    });

    it("resets cleanly", () => {
      garminCircuitBreaker.trip("test");
      garminCircuitBreaker._resetForTests();
      expect(garminCircuitBreaker.isOpen()).toBe(false);
      expect(garminCircuitBreaker.remainingMs()).toBe(0);
    });
  });

  describe("garminLoginBreaker", () => {
    it("is also open while the global one is, for the longer of the two waits", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const start = Date.now();
        garminLoginBreaker.trip("test");
        vi.setSystemTime(start + 10 * 60_000);
        garminCircuitBreaker.trip("test");
        expect(garminLoginBreaker.remainingMs()).toBe(GLOBAL_429_COOLDOWN_MS);

        // Its own 30 minutes are over; the global breaker's are not.
        vi.setSystemTime(start + GLOBAL_429_COOLDOWN_MS);
        expect(garminLoginBreaker.isOpen()).toBe(true);

        vi.setSystemTime(start + 10 * 60_000 + GLOBAL_429_COOLDOWN_MS);
        expect(garminLoginBreaker.isOpen()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("inFlightUsers mutex", () => {
    it("starts empty", () => {
      expect(inFlightUsers.size).toBe(0);
    });

    it("tracks per-user lock state", () => {
      inFlightUsers.add("user-1");
      expect(inFlightUsers.has("user-1")).toBe(true);
      expect(inFlightUsers.has("user-2")).toBe(false);

      inFlightUsers.add("user-2");
      expect(inFlightUsers.size).toBe(2);

      inFlightUsers.delete("user-1");
      expect(inFlightUsers.has("user-1")).toBe(false);
      expect(inFlightUsers.has("user-2")).toBe(true);
    });
  });

  describe("safety constants", () => {
    it("uses a generous global cooldown to outlast Garmin's IP ban window", () => {
      // The official python-garminconnect advice is "wait 60 seconds" — we
      // wait much longer because we don't know how widely the ban applies.
      expect(__testing.GLOBAL_429_COOLDOWN_MS).toBeGreaterThanOrEqual(15 * 60 * 1000);
    });

    it("enforces a minimum sync interval to prevent click-spam", () => {
      expect(__testing.MIN_SYNC_INTERVAL_MS).toBeGreaterThanOrEqual(60 * 1000);
    });

    it("keeps the per-sync activity cap small", () => {
      // Each sync pulls this many activities. Larger pages = more bytes,
      // more chance of triggering anti-abuse heuristics.
      expect(__testing.GARMIN_ACTIVITIES_PER_SYNC).toBeLessThanOrEqual(30);
    });

    it("bounds how many pages one sync may read", () => {
      // C26 (CODEBASE_ANALYSIS_2026-10-03): a sync pages back to its cutoff,
      // but one click must stay a small, fixed number of Garmin calls.
      expect(__testing.GARMIN_MAX_SYNC_PAGES).toBeGreaterThan(1);
      expect(__testing.GARMIN_MAX_SYNC_PAGES).toBeLessThanOrEqual(5);
    });

    it("holds the shared user lock longer than the slowest sync", () => {
      // Refresh, login, then every activity page, each at its full timeout:
      // a live sync must not outlast its cross-instance claim (C26).
      const slowestSyncMs = (2 + __testing.GARMIN_MAX_SYNC_PAGES) * __testing.GARMIN_CALL_TIMEOUT_MS;
      expect(__testing.USER_LOCK_TTL_MS).toBeGreaterThan(slowestSyncMs);
    });

    it("pages back to the last sync less a week, or 90 days on a first sync", () => {
      const now = new Date("2026-10-05T12:00:00Z");
      const DAY_MS = 24 * 60 * 60 * 1000;
      expect(__testing.garminSyncCutoff(new Date("2026-10-01T12:00:00Z"), now)).toEqual(
        new Date("2026-09-24T12:00:00Z"),
      );
      expect(__testing.garminSyncCutoff(null, now)).toEqual(new Date(now.getTime() - 90 * DAY_MS));
    });

    it("leaves a wide buffer before token expiry", () => {
      expect(__testing.TOKEN_EXPIRY_BUFFER_MS).toBeGreaterThanOrEqual(60 * 1000);
    });
  });

  describe("withTimeout (C4)", () => {
    it("passes through a value that settles before the budget", async () => {
      await expect(__testing.withTimeout(Promise.resolve("ok"), 1_000, "test")).resolves.toBe("ok");
    });

    it("rejects a hung promise once the budget elapses", async () => {
      vi.useFakeTimers();
      try {
        const pending = __testing.withTimeout(new Promise<never>(() => {}), 1_000, "test");
        const assertion = expect(pending).rejects.toThrow(/timed out/);
        await vi.advanceTimersByTimeAsync(1_001);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("withCircuitBreaker (C4 + breaker)", () => {
    it("trips the global breaker on a 429-looking error", async () => {
      await expect(
        __testing.withCircuitBreaker("getActivities", () =>
          Promise.reject(new Error("Request failed: 429 Too Many Requests")),
        ),
      ).rejects.toThrow();
      expect(__testing.garminCircuitBreaker.isOpen()).toBe(true);
    });

    it("trips only the login breaker when the call that hit the 429 was a login", async () => {
      await expect(
        __testing.withCircuitBreaker(
          "login",
          () => Promise.reject(new Error("Request failed: 429 Too Many Requests")),
          garminLoginBreaker,
        ),
      ).rejects.toThrow();
      expect(garminLoginBreaker.isOpen()).toBe(true);
      expect(garminCircuitBreaker.isOpen()).toBe(false);
    });

    it("does not trip a breaker on a non-429 error", async () => {
      await expect(
        __testing.withCircuitBreaker(
          "login",
          () => Promise.reject(new Error("invalid credentials")),
          garminLoginBreaker,
        ),
      ).rejects.toThrow(/invalid credentials/);
      // Closed means both are: this one is open whenever the global one is.
      expect(garminLoginBreaker.isOpen()).toBe(false);
    });

    it("times out a hung call without tripping the breaker", async () => {
      vi.useFakeTimers();
      try {
        const pending = __testing.withCircuitBreaker("getActivities", () => new Promise<never>(() => {}));
        const assertion = expect(pending).rejects.toThrow(/timed out/);
        await vi.advanceTimersByTimeAsync(__testing.GARMIN_CALL_TIMEOUT_MS + 10);
        await assertion;
        expect(__testing.garminCircuitBreaker.isOpen()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("looksLike429", () => {
  const { looksLike429 } = __testing;

  it("trusts a structured HTTP status over the message", () => {
    expect(looksLike429({ response: { status: 429 }, message: "Request failed" })).toBe(true);
    expect(looksLike429({ status: 429 })).toBe(true);
    // A non-429 status wins even when the text happens to mention 429.
    expect(looksLike429({ response: { status: 500 }, message: "upstream 429 relay" })).toBe(false);
  });

  it("falls back to a word-bounded message match", () => {
    expect(looksLike429(new Error("Request failed with status code 429"))).toBe(true);
    expect(looksLike429(new Error("HTTP 429: Too Many Requests"))).toBe(true);
    expect(looksLike429(new Error("Garmin rate limit reached"))).toBe(true);
  });

  it("does not trip the global breaker on digits that merely contain 429", () => {
    expect(looksLike429(new Error("Activity 14290 not found"))).toBe(false);
    expect(looksLike429(new Error("Activity 4291 not found"))).toBe(false);
    expect(looksLike429(new Error("read 84295 bytes then socket hang up"))).toBe(false);
    expect(looksLike429(new Error("invalid credentials"))).toBe(false);
  });
});

describe("withUserLock", () => {
  const { withUserLock } = __testing;

  it("rejects a concurrent operation for the same athlete and releases the lock afterwards", async () => {
    let release: () => void = () => {};
    const first = withUserLock("user-1", () => new Promise<string>((resolve) => { release = () => resolve("done"); }));
    await Promise.resolve();
    expect(inFlightUsers.has("user-1")).toBe(true);

    await expect(withUserLock("user-1", () => Promise.resolve("second"))).rejects.toThrow(/already in progress/);
    // A different athlete is not blocked by user-1's lock.
    await expect(withUserLock("user-2", () => Promise.resolve("other"))).resolves.toBe("other");

    release();
    await expect(first).resolves.toBe("done");
    expect(inFlightUsers.has("user-1")).toBe(false);
  });

  it("releases the lock when the operation throws", async () => {
    await expect(withUserLock("user-1", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(inFlightUsers.has("user-1")).toBe(false);
    await expect(withUserLock("user-1", () => Promise.resolve("again"))).resolves.toBe("again");
  });
});
