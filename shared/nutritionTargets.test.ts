import { describe, expect, it } from "vitest";

import {
  calculateBmr,
  calculateNutritionTarget,
  carryPeriodizationForward,
  defaultPeriodizationConfig,
  effectiveTarget,
  effectiveTargetWindowed,
  nextPeriodizationSettings,
  type PeriodizationConfig,
  type PeriodizationSettings,
  type StoredPeriodization,
  type TrainingLoadWindow,
} from "./nutritionTargets";

describe("calculateBmr (Mifflin–St Jeor)", () => {
  const body = { bodyweightKg: 80, heightCm: 180, ageYears: 30 };

  it("uses +5 for male", () => {
    // 10*80 + 6.25*180 − 5*30 + 5
    expect(calculateBmr({ ...body, sex: "male" })).toBe(1780);
  });

  it("uses −161 for female", () => {
    expect(calculateBmr({ ...body, sex: "female" })).toBe(1614);
  });

  it("uses the −78 midpoint when sex is unknown", () => {
    expect(calculateBmr({ ...body, sex: null })).toBe(1697);
  });
});

describe("calculateNutritionTarget", () => {
  const base = {
    bodyweightKg: 80,
    heightCm: 180,
    ageYears: 30,
    sex: "male" as const,
    activityLevel: "moderate" as const,
  };

  it("maintains at TDEE with no goal delta and fills carbs with the remainder", () => {
    const r = calculateNutritionTarget({ ...base, goalDirection: "maintain", goalRateKgPerWeek: 0 });
    expect(r.bmr).toBe(1780);
    expect(r.tdee).toBe(2759); // 1780 × 1.55
    expect(r.goalCalorieDelta).toBe(0);
    expect(r.calories).toBe(2759);
    expect(r.proteinG).toBe(144); // 1.8 × 80
    expect(r.fatG).toBe(80); // 1.0 × 80
    expect(r.carbG).toBe(365.8); // (2759 − 1296) / 4
    expect(r.reasonCodes).toHaveLength(0);
    expect(r.warning).toBeNull();
  });

  it("applies a deficit when losing (−rate × 7700 / 7)", () => {
    const r = calculateNutritionTarget({ ...base, goalDirection: "lose", goalRateKgPerWeek: 0.5 });
    expect(r.goalCalorieDelta).toBe(-550);
    expect(r.calories).toBe(2209);
  });

  it("applies a surplus when gaining", () => {
    const r = calculateNutritionTarget({ ...base, goalDirection: "gain", goalRateKgPerWeek: 0.25 });
    expect(r.goalCalorieDelta).toBe(275);
    expect(r.calories).toBe(3034);
  });

  it("floors calories for safety and flags it", () => {
    const r = calculateNutritionTarget({
      bodyweightKg: 50,
      heightCm: 160,
      ageYears: 60,
      sex: "female",
      activityLevel: "sedentary",
      goalDirection: "lose",
      goalRateKgPerWeek: 1.0,
    });
    expect(r.calories).toBe(1200); // floored from ~147
    expect(r.reasonCodes).toContain("calorie_floor_applied");
    expect(r.warning).toMatch(/floored/i);
  });

  it("clamps carbs to zero and re-raises calories to the protein+fat floor", () => {
    const r = calculateNutritionTarget({
      bodyweightKg: 120,
      heightCm: 175,
      ageYears: 40,
      sex: "male",
      activityLevel: "sedentary",
      goalDirection: "lose",
      goalRateKgPerWeek: 1.5,
    });
    expect(r.carbG).toBe(0);
    expect(r.reasonCodes).toContain("carbs_clamped_zero");
    // protein 216g + fat 120g = 864 + 1080 = 1944 kcal
    expect(r.calories).toBe(1944);
    // The goal alone was under the 1500 kcal floor, but the target is not at
    // it: the note says why carbs are 0, and nothing claims a floor.
    expect(r.warning).toMatch(/carbs set to 0/i);
    expect(r.reasonCodes).not.toContain("calorie_floor_applied");
  });

  it("honours overridden g/kg anchors", () => {
    const r = calculateNutritionTarget({
      ...base,
      goalDirection: "maintain",
      goalRateKgPerWeek: 0,
      proteinGPerKg: 2.2,
      fatGPerKg: 0.8,
    });
    expect(r.proteinG).toBe(176); // 2.2 × 80
    expect(r.fatG).toBe(64); // 0.8 × 80
  });

  it("flags a sex-neutral estimate when sex is unknown", () => {
    const r = calculateNutritionTarget({
      ...base,
      sex: null,
      goalDirection: "maintain",
      goalRateKgPerWeek: 0,
    });
    expect(r.reasonCodes).toContain("sex_neutral_bmr");
  });
});

describe("effectiveTarget (load periodisation)", () => {
  const baseTarget = { calories: 2000, proteinG: 150, carbG: 200, fatG: 60 };

  it("passes through unchanged when periodisation is disabled", () => {
    const r = effectiveTarget(baseTarget, 80, { enabled: false, referenceUtss: 50, carbGramsPerUtss: 2 });
    expect(r.scaled).toBe(false);
    expect(r.carbG).toBe(200);
    expect(r.calories).toBe(2000);
    expect(r.carbDeltaG).toBe(0);
  });

  it("passes through when there is no carb baseline to scale", () => {
    const r = effectiveTarget(
      { calories: 2000, proteinG: 150, carbG: null, fatG: 60 },
      80,
      { enabled: true, referenceUtss: 50, carbGramsPerUtss: 2 },
    );
    expect(r.scaled).toBe(false);
    expect(r.carbDeltaG).toBe(0);
  });

  it("adds carbs and calories above the reference load", () => {
    const r = effectiveTarget(baseTarget, 80, { enabled: true, referenceUtss: 50, carbGramsPerUtss: 2 });
    expect(r.scaled).toBe(true);
    expect(r.carbDeltaG).toBe(60); // (80 − 50) × 2
    expect(r.carbG).toBe(260);
    expect(r.calories).toBe(2240); // 2000 + 60 × 4
    expect(r.proteinG).toBe(150); // unchanged
    expect(r.fatG).toBe(60); // unchanged
  });

  it("floors carbs at zero on a rest day and reports the applied (post-floor) delta", () => {
    const r = effectiveTarget(
      { calories: 2000, proteinG: 150, carbG: 100, fatG: 60 },
      0,
      { enabled: true, referenceUtss: 50, carbGramsPerUtss: 3 },
    );
    // raw delta would be (0 − 50) × 3 = −150, but carbs floor at 0
    expect(r.carbG).toBe(0);
    expect(r.carbDeltaG).toBe(-100); // post-floor: 0 − 100
    expect(r.calories).toBe(1600); // 2000 + (−100 × 4)
  });
});

describe("effectiveTargetWindowed (past + future training)", () => {
  const base = { calories: 2000, proteinG: 150, carbG: 200, fatG: 60 };
  const emptyWindow = (dayUtss: number): TrainingLoadWindow => ({
    dayUtss,
    recentLoads: [],
    acuteEwma: null,
    chronicEwma: null,
    tsb: null,
    upcoming: [],
    phase: null,
    daysUntilRace: null,
  });
  const loadCfg: PeriodizationConfig = { enabled: true, referenceUtss: 50, carbGramsPerUtss: 2 };

  it("matches the single-day path when the window is empty", () => {
    const w = effectiveTargetWindowed(base, emptyWindow(80), loadCfg);
    const single = effectiveTarget(base, 80, loadCfg);
    expect(w.carbG).toBe(single.carbG);
    expect(w.carbDeltaG).toBe(single.carbDeltaG);
    expect(w.baseLoadDeltaG).toBe(60);
    expect(w.recoveryDeltaG).toBe(0);
    expect(w.preloadDeltaG).toBe(0);
  });

  it("keeps carbs up for recovery on a light day after a hard block, and bumps protein", () => {
    const window: TrainingLoadWindow = {
      ...emptyWindow(0), // rest day today
      recentLoads: [80, 90, 70], // hard recent days
      acuteEwma: 80,
      tsb: -20, // fatigued
    };
    const r = effectiveTargetWindowed(base, window, { ...loadCfg, recoveryEnabled: true });
    // base load alone would floor carbs toward 100 ((0−50)×2 = −100); recovery
    // refills, landing at 180 instead.
    expect(r.baseLoadDeltaG).toBe(-100);
    expect(r.recoveryDeltaG).toBe(80);
    expect(r.carbDeltaG).toBe(-20);
    expect(r.carbG).toBe(180);
    expect(r.proteinDeltaG).toBe(22.5); // 0.15 × 150 × intensity(=1)
    expect(r.proteinG).toBe(172.5);
    expect(r.calories).toBe(2010); // 2000 + (−20×4) + (22.5×4)
    expect(r.reasonCodes).toContain("recovery_topup");
  });

  it("does not apply recovery when the knob is off", () => {
    const window: TrainingLoadWindow = { ...emptyWindow(0), recentLoads: [80, 90, 70], acuteEwma: 80 };
    const r = effectiveTargetWindowed(base, window, loadCfg);
    expect(r.recoveryDeltaG).toBe(0);
    expect(r.proteinDeltaG).toBe(0);
    expect(r.carbG).toBe(100); // pure single-day floor behaviour
  });

  it("pre-loads carbs the day before a big planned session", () => {
    const window: TrainingLoadWindow = {
      ...emptyWindow(40),
      upcoming: [{ daysAhead: 1, plannedUtss: 120 }],
    };
    const r = effectiveTargetWindowed(base, window, {
      ...loadCfg,
      preloadCarbGramsPerUtss: 1.5,
      preloadDaysAhead: 1,
    });
    expect(r.preloadDeltaG).toBe(105); // (120−50)×1.5×(1/1)
    expect(r.baseLoadDeltaG).toBe(-20); // (40−50)×2
    expect(r.carbDeltaG).toBe(85);
    expect(r.carbG).toBe(285);
    expect(r.reasonCodes).toContain("carb_preload");
  });

  it("ignores upcoming sessions beyond the pre-load horizon", () => {
    const window: TrainingLoadWindow = {
      ...emptyWindow(40),
      upcoming: [{ daysAhead: 2, plannedUtss: 120 }],
    };
    const r = effectiveTargetWindowed(base, window, {
      ...loadCfg,
      preloadCarbGramsPerUtss: 1.5,
      preloadDaysAhead: 1,
    });
    expect(r.preloadDeltaG).toBe(0);
    expect(r.carbG).toBe(180); // base load only
  });

  it("carb-loads through race week and damps training carbs in the taper", () => {
    const raceWeek = effectiveTargetWindowed(
      base,
      { ...emptyWindow(30), phase: "race_week" },
      { ...loadCfg, phaseAware: true },
    );
    expect(raceWeek.preloadDeltaG).toBe(50); // 0.25 × 200
    // INVERTED 2026-08-22 (audit M17). This asserted 10 — "−40 base + 50
    // race-week" — which is the defect written down as the expectation: a race
    // week whose reduced volume eats four fifths of its own carb load. Training
    // less during race week is the POINT and must not be charged against carbs.
    expect(raceWeek.baseLoadDeltaG).toBe(0);
    expect(raceWeek.carbDeltaG).toBe(50);
    expect(raceWeek.reasonCodes).toContain("race_week");

    const taper = effectiveTargetWindowed(
      base,
      { ...emptyWindow(100), phase: "taper" },
      { ...loadCfg, phaseAware: true },
    );
    expect(taper.baseLoadDeltaG).toBe(85); // (100−50)×2 = 100, damped ×0.85
    expect(taper.reasonCodes).toContain("taper");
  });

  it("never nets a race-week CUT for an athlete who correctly rested (audit M17)", () => {
    // The sharpest case: rested all week, so no recovery credit to offset the
    // base-load penalty. At a steeper carb-per-UTSS slope this delivered 287.5 g
    // against a 350 g baseline the day before the race — an 18% cut, from the
    // carb-loading feature.
    const steep: PeriodizationConfig = {
      ...loadCfg,
      carbGramsPerUtss: 5,
      phaseAware: true,
      recoveryEnabled: true,
    };
    const r = effectiveTargetWindowed(
      base,
      { ...emptyWindow(0), recentLoads: [0, 0, 0, 0, 0, 0, 0], acuteEwma: 0, phase: "race_week" },
      steep,
    );

    expect(r.baseLoadDeltaG).toBe(0);
    expect(r.carbG).toBeGreaterThan(base.carbG);
    expect(r.carbDeltaG).toBe(50); // the race-week load, intact
  });

  it("still lets a HARD race-week day add carbs on top of the load", () => {
    // The floor only stops the drop from subtracting; a genuinely hard session
    // during race week is still fuelled.
    const r = effectiveTargetWindowed(
      base,
      { ...emptyWindow(100), phase: "race_week" },
      { ...loadCfg, phaseAware: true },
    );

    expect(r.baseLoadDeltaG).toBe(100); // (100−50)×2, undamped
    expect(r.carbDeltaG).toBe(150); // plus the 50 g race-week load
  });

  it("halves the cut for a light taper day instead of charging the full slope (audit M17)", () => {
    // This test used to PIN the opposite — taper.carbG === build.carbG — as a
    // recorded open question. Decided 2026-08-30: a taper reduces load on
    // purpose while keeping glycogen topped, so the reduction is damped by the
    // same 0.5 the recovery term already uses for "replace half of a load
    // gap". A light day cuts half as much in taper as in build; race week
    // keeps its stronger floor-at-zero.
    const light = { ...emptyWindow(30) };
    const taper = effectiveTargetWindowed(base, { ...light, phase: "taper" }, { ...loadCfg, phaseAware: true });
    const build = effectiveTargetWindowed(base, { ...light, phase: "build" }, { ...loadCfg, phaseAware: true });

    expect(build.baseLoadDeltaG).toBe(-40); // (30−50)×2, full slope
    expect(taper.baseLoadDeltaG).toBe(-20); // the same day, half the cut
    expect(taper.carbG ?? 0).toBeGreaterThan(build.carbG ?? 0);
    expect(taper.reasonCodes).toContain("taper");
  });

  it("caps the combined carb delta and keeps components summing to the total", () => {
    const window: TrainingLoadWindow = {
      ...emptyWindow(60),
      upcoming: [{ daysAhead: 1, plannedUtss: 150 }],
    };
    const r = effectiveTargetWindowed(base, window, {
      ...loadCfg,
      preloadCarbGramsPerUtss: 2,
      preloadDaysAhead: 1,
      maxCarbDeltaG: 60,
    });
    expect(r.carbDeltaG).toBe(60);
    expect(r.baseLoadDeltaG + r.recoveryDeltaG + r.preloadDeltaG).toBe(60);
    expect(r.carbG).toBe(260);
    expect(r.reasonCodes).toContain("carb_delta_capped");
  });

  // M-NEW-3 (MATHEMATICAL_AUDIT_2026-10-18): a zero sum was scaled by 0, so
  // components that exactly cancel were all reported as 0 g.
  it("keeps each component when they cancel exactly", () => {
    const window: TrainingLoadWindow = {
      ...emptyWindow(20), // (20 − 50) × 2 = −60
      recentLoads: [50], // (50 − 20) × 2 × 0.5 = +30
      upcoming: [{ daysAhead: 1, plannedUtss: 65 }], // (65 − 50) × 2 = +30
    };
    const r = effectiveTargetWindowed(base, window, {
      ...loadCfg,
      recoveryEnabled: true,
      preloadCarbGramsPerUtss: 2,
      preloadDaysAhead: 1,
    });
    expect(r.baseLoadDeltaG).toBe(-60);
    expect(r.recoveryDeltaG).toBe(30);
    expect(r.preloadDeltaG).toBe(30);
    expect(r.carbDeltaG).toBe(0);
    expect(r.carbG).toBe(200);
    expect(r.explanation).toContain("-60g");
    expect(r.explanation).toContain("recovery +30g");
  });

  // C47 (CODEBASE_ANALYSIS_2026-10-03): the calorie floor only limits a cut. A
  // manual baseline already under it is the athlete's number: it must not be
  // reported as floored when nothing moved, nor inflated up to the floor.
  describe("a baseline already below the calorie floor (C47)", () => {
    const manual = { calories: 1000, proteinG: 80, carbG: 100, fatG: 30 };

    it("leaves it unchanged, with no floor reason, when the adjustment is zero", () => {
      const day = effectiveTargetWindowed(manual, emptyWindow(50), loadCfg);
      expect(day.calories).toBe(1000);
      expect(day.carbDeltaG).toBe(0);
      expect(day.reasonCodes).not.toContain("effective_calorie_floor_applied");
    });

    it("applies a small positive adjustment as computed, not inflated to the floor", () => {
      const day = effectiveTargetWindowed(manual, emptyWindow(55), loadCfg);
      expect(day.baseLoadDeltaG).toBe(10); // (55−50)×2, not scaled up to +50 g
      expect(day.carbDeltaG).toBe(10);
      expect(day.calories).toBe(1040);
      expect(day.reasonCodes).not.toContain("effective_calorie_floor_applied");
    });

    it("holds it at the baseline on a cut, and says the floor did that", () => {
      const day = effectiveTargetWindowed(manual, emptyWindow(30), loadCfg);
      expect(day.baseLoadDeltaG).toBe(0); // (30−50)×2 = −40, stopped by the floor
      expect(day.carbDeltaG).toBe(0);
      expect(day.calories).toBe(1000);
      expect(day.reasonCodes).toContain("effective_calorie_floor_applied");
    });
  });

  it("passes through untouched when periodisation is disabled, even with a rich window", () => {
    const window: TrainingLoadWindow = {
      ...emptyWindow(0),
      recentLoads: [90, 90],
      upcoming: [{ daysAhead: 1, plannedUtss: 150 }],
      phase: "race_week",
    };
    const r = effectiveTargetWindowed(base, window, {
      enabled: false,
      referenceUtss: 50,
      carbGramsPerUtss: 2,
      recoveryEnabled: true,
      phaseAware: true,
      preloadCarbGramsPerUtss: 2,
    });
    expect(r.scaled).toBe(false);
    expect(r.carbG).toBe(200);
    expect(r.proteinG).toBe(150);
    expect(r.carbDeltaG).toBe(0);
  });
});

describe("defaultPeriodizationConfig", () => {
  it("references the recent average load with a half-proportional slope", () => {
    const c = defaultPeriodizationConfig(300, 60);
    expect(c.referenceUtss).toBe(60);
    expect(c.carbGramsPerUtss).toBe(2.5); // (300 / 60) × 0.5
  });

  it("falls back to a sane reference when there is no load history", () => {
    const c = defaultPeriodizationConfig(300, 0);
    expect(c.referenceUtss).toBe(50);
    expect(c.carbGramsPerUtss).toBe(3); // (300 / 50) × 0.5
  });

  it("floors a near-zero recent average so the slope can't explode", () => {
    // Without the floor, referenceUtss = 3 → carbGramsPerUtss = 50, so a single
    // 50 UTSS day would add ~2350 g of carbs. Floored at 25 it stays bounded.
    const c = defaultPeriodizationConfig(300, 3);
    expect(c.referenceUtss).toBe(25);
    expect(c.carbGramsPerUtss).toBe(6); // (300 / 25) × 0.5
  });
});

// CL33 / CL20 (CODEBASE_ANALYSIS_2026-10-03): a new carb baseline must re-base
// the knobs derived from the old one, and a macros-only save must keep the
// current version's periodisation.
describe("nextPeriodizationSettings", () => {
  /** A periodised version saved with the defaults for `carbG` (assumed reference 50). */
  function storedDefaults(carbG: number): StoredPeriodization {
    const cfg = defaultPeriodizationConfig(carbG, null);
    return {
      carbG,
      periodizationEnabled: true,
      referenceUtss: cfg.referenceUtss,
      carbGramsPerUtss: cfg.carbGramsPerUtss,
      recoveryEnabled: true,
      recoveryProteinBumpFrac: cfg.recoveryProteinBumpFrac,
      preloadCarbGramsPerUtss: cfg.preloadCarbGramsPerUtss,
      preloadDaysAhead: cfg.preloadDaysAhead,
      phaseAware: true,
      maxCarbDeltaG: cfg.maxCarbDeltaG,
    };
  }

  function toConfig(p: PeriodizationSettings): PeriodizationConfig {
    return {
      enabled: p.periodizationEnabled,
      referenceUtss: p.referenceUtss ?? 0,
      carbGramsPerUtss: p.carbGramsPerUtss ?? 0,
      maxCarbDeltaG: p.maxCarbDeltaG ?? undefined,
    };
  }

  const choose = (carbG: number | null) => ({
    carbG,
    periodize: true,
    recoveryEnabled: true,
    phaseAware: true,
  });

  it("re-bases the slope, pre-load and cap when the carb baseline is cut", () => {
    const next = nextPeriodizationSettings(storedDefaults(400), choose(150), null);
    const base = { calories: null, proteinG: 150, carbG: 150, fatG: 70 };

    // The finding's numbers: copied knobs gave 0 g and 430 g; a fresh config 75 g and 255 g.
    expect(effectiveTarget(base, 0, toConfig(next)).carbG).toBe(75);
    expect(effectiveTarget(base, 120, toConfig(next)).carbG).toBe(255);
    const fresh = defaultPeriodizationConfig(150, null);
    expect(next).toMatchObject({
      referenceUtss: 50,
      carbGramsPerUtss: fresh.carbGramsPerUtss,
      preloadCarbGramsPerUtss: fresh.preloadCarbGramsPerUtss,
      maxCarbDeltaG: fresh.maxCarbDeltaG,
    });
  });

  it("keeps a measured reference and any custom slope, scaled", () => {
    const current = { ...storedDefaults(300), referenceUtss: 30, carbGramsPerUtss: 6 };
    const next = nextPeriodizationSettings(current, choose(150), 80);
    expect(next.referenceUtss).toBe(30);
    expect(next.carbGramsPerUtss).toBe(3);
  });

  // The placeholder reference was carried forward like a measured one, so the
  // editor's "log a few sessions, then save again" never calibrated anything.
  describe("a version saved from the assumed reference", () => {
    it("takes the athlete's own typical load once there is one, and the rates with it", () => {
      const next = nextPeriodizationSettings(storedDefaults(350), choose(350), 30);
      const own = defaultPeriodizationConfig(350, 30);
      expect(next).toMatchObject({
        referenceUtss: 30,
        carbGramsPerUtss: own.carbGramsPerUtss,
        preloadCarbGramsPerUtss: own.preloadCarbGramsPerUtss,
        maxCarbDeltaG: own.maxCarbDeltaG,
      });
      // Their average day is a baseline day, no longer 280 g.
      const base = { calories: null, proteinG: 150, carbG: 350, fatG: 70 };
      expect(effectiveTarget(base, 30, toConfig(storedDefaults(350))).carbG).toBe(280);
      expect(effectiveTarget(base, 30, toConfig(next)).carbG).toBe(350);
    });

    it("is not measured again after that", () => {
      const measured = nextPeriodizationSettings(storedDefaults(350), choose(350), 30);
      const again = nextPeriodizationSettings({ ...measured, carbG: 350 }, choose(350), 80);
      expect(again).toEqual(measured);
    });

    it("stays as it is with no training yet, and through a macros-only save", () => {
      const { carbG: _, ...saved } = storedDefaults(350);
      expect(nextPeriodizationSettings(storedDefaults(350), choose(350), null)).toEqual(saved);
      expect(nextPeriodizationSettings(storedDefaults(350), choose(350), 0)).toEqual(saved);
      expect(carryPeriodizationForward(storedDefaults(350), 350)).toEqual(saved);
    });

    it("is still recognised after its rates were re-based and rounded", () => {
      // 104 g: 1 g per UTSS and a pre-load of 0.5, re-based onto 250 g (defaults 2.5 and 1.3).
      const rebasedVersion = {
        ...storedDefaults(250),
        carbGramsPerUtss: 2.4,
        preloadCarbGramsPerUtss: 1.2,
      };
      expect(nextPeriodizationSettings(rebasedVersion, choose(250), 30).referenceUtss).toBe(30);
    });

    it("keeps its choices that do not follow from the reference", () => {
      const current = {
        ...storedDefaults(350),
        recoveryProteinBumpFrac: 0.3,
        preloadDaysAhead: 2,
        maxCarbDeltaG: 100,
      };
      expect(nextPeriodizationSettings(current, choose(350), 30)).toMatchObject({
        referenceUtss: 30,
        recoveryProteinBumpFrac: 0.3,
        preloadDaysAhead: 2,
        maxCarbDeltaG: 100,
      });
    });

    it("keeps rates that were chosen for it", () => {
      const slope = { ...storedDefaults(350), carbGramsPerUtss: 2 };
      expect(nextPeriodizationSettings(slope, choose(350), 30)).toMatchObject({
        referenceUtss: 50,
        carbGramsPerUtss: 2,
      });
      const preload = { ...storedDefaults(350), preloadCarbGramsPerUtss: 4 };
      expect(nextPeriodizationSettings(preload, choose(350), 30)).toMatchObject({
        referenceUtss: 50,
        preloadCarbGramsPerUtss: 4,
      });
    });
  });

  it("leaves every knob as saved when the baseline is unchanged", () => {
    const current = { ...storedDefaults(250), carbGramsPerUtss: 2.37 };
    const next = nextPeriodizationSettings(current, choose(250), 80);
    expect(next).toMatchObject({ carbGramsPerUtss: 2.37, maxCarbDeltaG: current.maxCarbDeltaG });
  });

  it("seeds from the defaults when the current version has no carb baseline", () => {
    const current: StoredPeriodization = { ...storedDefaults(250), carbG: null };
    const next = nextPeriodizationSettings(current, choose(200), null);
    expect(next.maxCarbDeltaG).toBe(defaultPeriodizationConfig(200, null).maxCarbDeltaG);
  });

  it("turns everything off without a carb baseline to scale", () => {
    const next = nextPeriodizationSettings(storedDefaults(250), choose(null), null);
    expect(next).toMatchObject({
      periodizationEnabled: false,
      carbGramsPerUtss: null,
      recoveryEnabled: false,
      phaseAware: false,
      maxCarbDeltaG: null,
    });
  });

  it("carries a periodised version's flags forward onto new macros", () => {
    const carried = carryPeriodizationForward(storedDefaults(400), 150);
    expect(carried).toMatchObject({
      periodizationEnabled: true,
      recoveryEnabled: true,
      phaseAware: true,
      preloadDaysAhead: 1,
      maxCarbDeltaG: 112.5,
    });
  });

  it("carries a flat version forward as flat", () => {
    const flat: StoredPeriodization = {
      ...storedDefaults(250),
      periodizationEnabled: false,
      recoveryEnabled: false,
      phaseAware: false,
    };
    expect(carryPeriodizationForward(flat, 200).periodizationEnabled).toBe(false);
  });
});
