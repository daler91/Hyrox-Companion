import { beforeEach, describe, expect, it, vi } from "vitest";

import { __testing } from "./garmin";
import { getRuntimeCache, setRuntimeCache } from "./sharedRuntimeState";

/**
 * W14: a 429 seen by one instance reaches the others through
 * server_runtime_cache. That half is skipped under NODE_ENV=test, so the other
 * Garmin tests only ever see one instance. Here it runs, with a map in place of
 * the table.
 */

const table = vi.hoisted(() => new Map<string, unknown>());

vi.mock("./env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./env")>();
  return { ...actual, env: { ...actual.env, NODE_ENV: "development" } };
});
vi.mock("./sharedRuntimeState", () => ({
  getRuntimeCache: vi.fn(),
  setRuntimeCache: vi.fn(),
  claimRuntimeCacheKey: vi.fn(),
  deleteRuntimeCache: vi.fn(),
}));
vi.mock("./storage", () => ({ storage: {} }));

const { garminCircuitBreaker, garminLoginBreaker, withCircuitBreaker } = __testing;

const rateLimited = () => Promise.reject(new Error("Request failed: 429 Too Many Requests"));

/** An instance that never saw the 429 has nothing about it in its own memory. */
function continueOnAnotherInstance(): void {
  garminCircuitBreaker._resetForTests();
  garminLoginBreaker._resetForTests();
}

beforeEach(() => {
  table.clear();
  continueOnAnotherInstance();
  vi.mocked(getRuntimeCache).mockImplementation((key) => Promise.resolve(table.get(key) as never));
  vi.mocked(setRuntimeCache).mockImplementation((key, value) => {
    table.set(key, value);
    return Promise.resolve();
  });
});

describe("429 breakers across instances (W14)", () => {
  it("stops logins, and only logins, everywhere after one was rate limited", async () => {
    await expect(withCircuitBreaker("login", rateLimited, garminLoginBreaker)).rejects.toThrow(
      /429/,
    );
    continueOnAnotherInstance();

    const login = vi.fn(() => Promise.resolve());
    await expect(withCircuitBreaker("login", login, garminLoginBreaker)).rejects.toThrow(
      /try again in about 30 minutes/,
    );
    expect(login).not.toHaveBeenCalled();
    await expect(
      withCircuitBreaker("getActivities", () => Promise.resolve("activities")),
    ).resolves.toBe("activities");
  });

  it("stops every Garmin call everywhere after an API call was rate limited", async () => {
    await expect(withCircuitBreaker("getActivities", rateLimited)).rejects.toThrow(/429/);

    const call = vi.fn(() => Promise.resolve());
    for (const breaker of [garminCircuitBreaker, garminLoginBreaker]) {
      continueOnAnotherInstance();
      await expect(withCircuitBreaker("next call", call, breaker)).rejects.toThrow(
        /try again in about 30 minutes/,
      );
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("goes by its own memory while the shared table can't be reached", async () => {
    vi.mocked(getRuntimeCache).mockRejectedValue(new Error("connection refused"));
    vi.mocked(setRuntimeCache).mockRejectedValue(new Error("connection refused"));

    await expect(
      withCircuitBreaker("login", () => Promise.resolve("in"), garminLoginBreaker),
    ).resolves.toBe("in");
    await expect(withCircuitBreaker("login", rateLimited, garminLoginBreaker)).rejects.toThrow(
      /429/,
    );

    await expect(
      withCircuitBreaker("login", () => Promise.resolve("in"), garminLoginBreaker),
    ).rejects.toThrow(/try again in about 30 minutes/);
  });
});
