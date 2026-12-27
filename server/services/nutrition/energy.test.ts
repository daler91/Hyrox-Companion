import { beforeEach, describe, expect, it, vi } from "vitest";

import { storage } from "../../storage";
import { resolveDayEnergy } from "./energy";

vi.mock("../../storage", () => ({
  storage: {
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
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([]);
  });

  it("sums the day's measured workout calories and uses the measured path", async () => {
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
      { calories: 400, duration: 40 },
      { calories: 250, duration: 30 },
    ] as never);

    const out = await resolveDayEnergy("u1", makeUser(), "2026-06-11", 2500);

    expect(storage.analytics.getWorkoutLogsByDateRange).toHaveBeenCalledWith(
      "u1",
      "2026-06-11",
      "2026-06-11",
    );
    expect(out).toMatchObject({ basis: "measured", activeKcal: 650, inKcal: 2500 });
  });

  it.each([
    ["for its minutes", 15, 151],
    ["as an hour when its length is unknown", null, 606],
  ])("estimates a session without calories %s, beside the measured ones", async (_, duration, kcal) => {
    vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mockResolvedValue([
      { calories: 400, duration: 40 },
      { calories: null, duration },
    ] as never);

    const out = await resolveDayEnergy("u1", makeUser(), "2026-06-11", 2500);

    // 1730 × (1.55 − 1.2) = 605.5 kcal for a typical day's training.
    expect(out).toMatchObject({ basis: "estimated", activeKcal: 400 + kcal });
  });

  it("falls back to the static estimate when no workout carries calories", async () => {
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
      { calories: 0 },
      { calories: null },
    ] as never);

    const out = await resolveDayEnergy("u1", makeUser(), "2026-06-11", 2000);

    expect(out?.basis).toBe("estimated");
  });

  it("returns null when the user is missing or lacks BMR inputs", async () => {
    expect(await resolveDayEnergy("u1", undefined, "2026-06-11", 2000)).toBeNull();
    expect(await resolveDayEnergy("u1", makeUser({ heightCm: null }), "2026-06-11", 2000)).toBeNull();
    // No BMR profile → the workout read is skipped too.
    expect(vi.mocked(storage.analytics).getWorkoutLogsByDateRange.mock.calls).toHaveLength(0);
  });

  it("ignores an unknown activity level rather than crashing the multiplier", async () => {
    // A session WAS logged, it just carries no calories — otherwise this takes
    // the rest-day path below and never reaches the multiplier at all.
    vi.mocked(storage.analytics.getWorkoutLogsByDateRange).mockResolvedValue([
      { calories: null },
    ] as never);

    const out = await resolveDayEnergy("u1", makeUser({ activityLevel: "bogus" }), "2026-06-11", 2000);

    expect(out?.basis).toBe("estimated");
    expect(out?.reasonCodes).toContain("assumed_moderate_activity");
  });

  it("treats a day with nothing logged as a rest day, not a typical training day", async () => {
    // The beforeEach mocks zero workouts. The estimate used to apply the
    // athlete's typical-day multiplier here, crediting a very_active athlete
    // 1613 kcal of "training" on a day they did not train — more than the
    // measured path gives a real 600 kcal session (audit H14).
    const out = await resolveDayEnergy("u1", makeUser(), "2026-06-11", 2000);

    expect(out?.basis).toBe("estimated");
    expect(out?.activeKcal).toBe(0);
    expect(out?.reasonCodes).toContain("no_training_logged");
  });
});
