import { describe, expect, it } from "vitest";

import { computeEnergyBalance } from "./energyBalance";

// Male 75kg / 180cm / 30y → Mifflin–St Jeor BMR = 750 + 1125 − 150 + 5 = 1730.
const PROFILE = {
  bodyweightKg: 75,
  heightCm: 180,
  ageYears: 30,
  sex: "male" as const,
  activityLevel: "moderate" as const,
};

/** The balance of an athlete whose profile has all a BMR needs. */
function balanceOf(input: Parameters<typeof computeEnergyBalance>[0]) {
  const balance = computeEnergyBalance(input);
  if (!balance) throw new Error("no balance: the profile lacks bodyweight, height or age");
  return balance;
}

describe("computeEnergyBalance", () => {
  it("uses measured workout calories on top of a sedentary base (no double-counting)", () => {
    const out = computeEnergyBalance({ ...PROFILE, intakeKcal: 2500, measuredActiveKcal: 600 });

    expect(out).toMatchObject({
      basis: "measured",
      bmrKcal: 1730,
      activeKcal: 600,
      outKcal: 2676, // 1730 × 1.2 + 600
      inKcal: 2500,
      balanceKcal: -176,
    });
    expect(out?.reasonCodes).toContain("measured_active_kcal");
  });

  it("estimates from the static activity multiplier when nothing was measured", () => {
    const out = computeEnergyBalance({ ...PROFILE, intakeKcal: 2500, measuredActiveKcal: null });

    expect(out).toMatchObject({ basis: "estimated", outKcal: 2682 }); // 1730 × 1.55
    expect(out?.explanation).toContain("Connect Strava or Garmin");
  });

  it("treats zero measured calories as unmeasured", () => {
    const out = computeEnergyBalance({ ...PROFILE, intakeKcal: 2000, measuredActiveKcal: 0 });
    expect(out?.basis).toBe("estimated");
  });

  it("assumes a moderate activity level when none is set", () => {
    const out = computeEnergyBalance({
      ...PROFILE,
      activityLevel: null,
      intakeKcal: 2000,
      measuredActiveKcal: null,
    });

    expect(out?.outKcal).toBe(2682);
    expect(out?.reasonCodes).toContain("assumed_moderate_activity");
  });

  it("uses the sex-neutral BMR midpoint when sex is unknown", () => {
    const out = computeEnergyBalance({
      ...PROFILE,
      sex: null,
      intakeKcal: 2000,
      measuredActiveKcal: 500,
    });

    expect(out?.bmrKcal).toBe(1647); // 750 + 1125 − 150 − 78
    expect(out?.reasonCodes).toContain("sex_neutral_bmr");
  });

  it("returns null when the BMR profile is incomplete", () => {
    expect(
      computeEnergyBalance({
        ...PROFILE,
        heightCm: null,
        intakeKcal: 2000,
        measuredActiveKcal: 600,
      }),
    ).toBeNull();
    expect(
      computeEnergyBalance({ ...PROFILE, ageYears: 0, intakeKcal: 2000, measuredActiveKcal: 600 }),
    ).toBeNull();
  });

  it("clamps negative intake to zero", () => {
    const out = computeEnergyBalance({ ...PROFILE, intakeKcal: -50, measuredActiveKcal: 600 });
    expect(out?.inKcal).toBe(0);
    expect(out?.balanceKcal).toBe(-2676);
  });
});

describe("energy balance — a rest day must not out-burn a real session (audit H14)", () => {
  const athlete = {
    intakeKcal: 2500,
    bodyweightKg: 80,
    heightCm: 182,
    ageYears: 30,
    sex: "male" as const,
    activityLevel: "very_active" as const,
  };

  it("credits no training on a day with nothing logged", () => {
    const rest = balanceOf({ ...athlete, measuredActiveKcal: null, unmeasuredMinutes: 0 });
    expect(rest.activeKcal).toBe(0);
    expect(rest.reasonCodes).toContain("no_training_logged");
    // Daily living only, so an ordinary intake is a surplus on a rest day.
    expect(rest.balanceKcal).toBeGreaterThan(0);
  });

  it("no longer reports a bigger burn for a rest day than for a measured session", () => {
    // The inversion: an unmeasured rest day used to be credited 1613 kcal of
    // "training" for a very_active athlete, against 600 for a real synced
    // session — so measuring a genuine workout made the app think the athlete
    // had burned 655 kcal LESS that day.
    const rest = balanceOf({ ...athlete, measuredActiveKcal: null, unmeasuredMinutes: 0 });
    const measured = balanceOf({ ...athlete, measuredActiveKcal: 600, unmeasuredMinutes: 0 });

    expect(rest.activeKcal).toBeLessThan(measured.activeKcal);
    expect(rest.outKcal).toBeLessThan(measured.outKcal);
  });

  it("still estimates from the typical day when a session was logged but not measured", () => {
    const unmeasured = balanceOf({ ...athlete, measuredActiveKcal: null, unmeasuredMinutes: 60 });
    expect(unmeasured.basis).toBe("estimated");
    expect(unmeasured.activeKcal).toBeGreaterThan(0);
    expect(unmeasured.reasonCodes).toContain("typical_day_activity_estimate");
    // And says so, rather than implying it measured today.
    expect(unmeasured.explanation).toContain("TYPICAL day");
  });

  it("measures active calories above daily living on both paths", () => {
    // The estimated path used to report tdee − bmr, folding in the non-exercise
    // living that the measured path accounts for separately, so the two numbers
    // were not comparable.
    const measured = balanceOf({ ...athlete, measuredActiveKcal: 600, unmeasuredMinutes: 0 });
    expect(measured.outKcal - measured.activeKcal).toBe(
      balanceOf({ ...athlete, measuredActiveKcal: null, unmeasuredMinutes: 0 }).outKcal,
    );
  });

  it("keeps the old typical-day estimate for a caller that cannot say what was logged", () => {
    const legacy = balanceOf({ ...athlete, measuredActiveKcal: null });
    expect(legacy.basis).toBe("estimated");
    expect(legacy.activeKcal).toBeGreaterThan(0);
  });
});

describe("a day with some sessions measured and some not", () => {
  const day = { ...PROFILE, activityLevel: "active" as const, intakeKcal: 2700 };
  const out = (measuredActiveKcal: number | null, unmeasuredMinutes: number) =>
    balanceOf({ ...day, measuredActiveKcal, unmeasuredMinutes });

  it("never burns less for one more session", () => {
    // A 90-minute session typed in by hand, then a synced 180 kcal jog: the jog
    // used to replace the session, 2984 kcal out becoming 2256.
    expect(out(null, 90).outKcal).toBe(2984);
    expect(out(180, 90).outKcal).toBe(2984 + 180);
    for (const minutes of [5, 20, 45, 60, 150]) {
      expect(out(180, minutes).outKcal).toBeGreaterThan(out(null, minutes).outKcal);
      expect(out(180, minutes).outKcal).toBeGreaterThan(out(180, 0).outKcal);
    }
  });

  it("counts a short session for its minutes, not for a typical day's training", () => {
    // 1730 × (1.725 − 1.2) = 908 kcal is the whole typical day.
    expect(out(600, 0).activeKcal).toBe(600);
    expect(out(600, 10).activeKcal).toBe(751);
    expect(out(null, 10).activeKcal).toBe(151);
  });

  it("says which part was measured, and adds up", () => {
    const mixed = out(600, 10);
    expect(mixed.basis).toBe("estimated");
    expect(mixed.reasonCodes).toEqual(["measured_active_kcal", "typical_day_activity_estimate"]);
    expect(mixed.explanation).toContain(
      "2076 kcal daily living (BMR × 1.2) + 600 kcal measured training + 151 kcal estimated, " +
        "from your active activity level, for training with no measured calories = 2827 kcal.",
    );
  });
});
