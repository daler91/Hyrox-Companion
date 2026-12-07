import { beforeEach, describe, expect, it, vi } from "vitest";

import { storage } from "../../storage";
import { resolveDayEnergy } from "./energy";

vi.mock("../../storage", () => ({
  storage: {
    users: { getUser: vi.fn() },
    analytics: { getWorkoutLogsByDateRange: vi.fn() },
  },
}));

// Male 75kg / 180cm / 30y → BMR 1730 (see shared/energyBalance.test.ts).
function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    bodyweightKg: 75,
    heightCm: 180,
    age: 30,
    gender: "male",
    activityLevel: "moderate",
    ...overrides,
  } as never;
}

describe("resolveDayEnergy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(storage.users.getUser).mockResolvedValue(makeUser());
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
  });

  it("sums the day's measured workout calories and uses the measured path", async () => {
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
      { calories: 400 },
      { calories: 250 },
      { calories: null },
    ] as never);

    const out = await resolveDayEnergy("u1", "2026-06-11", 2500);

    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith(
      "u1",
      "2026-06-11",
      "2026-06-11",
    );
    expect(out).toMatchObject({ basis: "measured", activeKcal: 650, inKcal: 2500 });
  });

  it("falls back to the static estimate when no workout carries calories", async () => {
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
      { calories: 0 },
      { calories: null },
    ] as never);

    const out = await resolveDayEnergy("u1", "2026-06-11", 2000);

    expect(out?.basis).toBe("estimated");
  });

  it("returns null when the user is missing or lacks BMR inputs", async () => {
    vi.mocked(storage.users.getUser).mockResolvedValue(undefined);
    expect(await resolveDayEnergy("u1", "2026-06-11", 2000)).toBeNull();

    vi.mocked(storage.users.getUser).mockResolvedValue(makeUser({ heightCm: null }));
    expect(await resolveDayEnergy("u1", "2026-06-11", 2000)).toBeNull();
  });

  it("ignores an unknown activity level rather than crashing the multiplier", async () => {
    vi.mocked(storage.users.getUser).mockResolvedValue(makeUser({ activityLevel: "bogus" }));
    // A session WAS logged, it just carries no calories — otherwise this takes
    // the rest-day path below and never reaches the multiplier at all.
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
      { calories: null },
    ] as never);

    const out = await resolveDayEnergy("u1", "2026-06-11", 2000);

    expect(out?.basis).toBe("estimated");
    expect(out?.reasonCodes).toContain("assumed_moderate_activity");
  });

  it("treats a day with nothing logged as a rest day, not a typical training day", async () => {
    // The beforeEach mocks zero workouts. The estimate used to apply the
    // athlete's typical-day multiplier here, crediting a very_active athlete
    // 1613 kcal of "training" on a day they did not train — more than the
    // measured path gives a real 600 kcal session (audit H14).
    const out = await resolveDayEnergy("u1", "2026-06-11", 2000);

    expect(out?.basis).toBe("estimated");
    expect(out?.activeKcal).toBe(0);
    expect(out?.reasonCodes).toContain("no_training_logged");
  });
  it("uses a preloaded user row instead of reading it again", async () => {
    const out = await resolveDayEnergy("u1", "2026-06-11", 2000, makeUser());

    expect(storage.users.getUser).not.toHaveBeenCalled();
    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith("u1", "2026-06-11", "2026-06-11");
    expect(out?.bmrKcal).toBe(1730);
  });

  it("treats a preloaded null user as not found without any reads", async () => {
    expect(await resolveDayEnergy("u1", "2026-06-11", 2000, null)).toBeNull();
    expect(storage.users.getUser).not.toHaveBeenCalled();
    expect(storage.analytics.getWorkoutLogsByDateRange).not.toHaveBeenCalled();
  });
});
