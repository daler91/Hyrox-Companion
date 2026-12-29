/**
 * Pure calculators for nutrition targets. DB-free and browser-safe (imported by
 * both the server route layer and the client TargetsDialog), mirroring the style
 * of `shared/maf.ts`: typed Input/Result shapes, `reasonCodes` + `explanation`
 * for transparency, and no I/O.
 *
 * Two concerns live here:
 *   1. Feature A — a calorie + macro target from the athlete's profile
 *      (Mifflin–St Jeor BMR → TDEE → goal adjustment → g/kg macros).
 *   2. Feature B — the training-day-aware "effective" target: scale a baseline's
 *      carbs (and therefore calories) by a day's actual training load (UTSS),
 *      keeping protein/fat anchored to bodyweight.
 */

// Atwater factors live in ONE place so a target and a logged total can never be
// computed against different ones (the L6 lesson, applied before it could bite).
import { round1 } from "./numeric";
import { KCAL_PER_G_CARB, KCAL_PER_G_FAT, KCAL_PER_G_PROTEIN } from "./nutritionScaling";

export type ActivityLevel = "sedentary" | "light" | "moderate" | "active" | "very_active";
export type WeightGoalDirection = "lose" | "maintain" | "gain";
// BMR needs a binary sex term; null / "prefer not to say" → a neutral midpoint.
export type BmrSex = "male" | "female" | null;

// Mifflin–St Jeor activity multipliers (BMR → TDEE).
export const ACTIVITY_MULTIPLIERS: Record<ActivityLevel, number> = {
  sedentary: 1.2,
  light: 1.375,
  moderate: 1.55,
  active: 1.725,
  very_active: 1.9,
};

const KCAL_PER_KG_BODYWEIGHT = 7700; // ~7700 kcal per kg of body mass
const DAYS_PER_WEEK = 7;

// g/kg anchors — the chosen macro method. Overridable per call.
export const DEFAULT_PROTEIN_G_PER_KG = 1.8;
export const DEFAULT_FAT_G_PER_KG = 1.0;

// Calorie floors so an aggressive deficit can't produce an unsafe target.
const CALORIE_FLOOR_FEMALE = 1200;
const CALORIE_FLOOR_DEFAULT = 1500;

/**
 * The floor that applies to every athlete regardless of profile. The effective
 * (training-load-scaled) target enforces this rather than the per-sex floor
 * above, because a stored `nutrition_targets` row carries neither sex nor the
 * floor its baseline was created under — see `PeriodizationConfig.calorieFloor`
 * for how a caller that does know supplies the exact one.
 */
export const ABSOLUTE_CALORIE_FLOOR = CALORIE_FLOOR_FEMALE;

function roundKcal(n: number): number {
  return Math.round(n);
}

export interface BmrInput {
  bodyweightKg: number;
  heightCm: number;
  ageYears: number;
  sex: BmrSex;
}

/**
 * Mifflin–St Jeor BMR (kcal/day). The sex term is +5 (male) or −161 (female);
 * when sex is unknown (null / "prefer not to say") we use the midpoint (−78) so
 * the estimate is unbiased rather than defaulting to one sex.
 */
export function calculateBmr(input: BmrInput): number {
  const base = 10 * input.bodyweightKg + 6.25 * input.heightCm - 5 * input.ageYears;
  let sexTerm: number;
  if (input.sex === "male") sexTerm = 5;
  else if (input.sex === "female") sexTerm = -161;
  else sexTerm = (5 + -161) / 2;
  return base + sexTerm;
}

export interface NutritionTargetInput extends BmrInput {
  activityLevel: ActivityLevel;
  goalDirection: WeightGoalDirection;
  /** Magnitude of target weight change per week (kg, >= 0); ignored when maintaining. */
  goalRateKgPerWeek: number;
  proteinGPerKg?: number;
  fatGPerKg?: number;
}

export interface NutritionTargetResult {
  bmr: number;
  tdee: number;
  calories: number;
  proteinG: number;
  carbG: number;
  fatG: number;
  /** Signed kcal/day applied to TDEE for the goal (negative = deficit). */
  goalCalorieDelta: number;
  reasonCodes: string[];
  warning: string | null;
  explanation: string;
}

/**
 * Full target derivation: BMR → TDEE → goal-adjusted calories → g/kg macros with
 * carbs filling the remainder. Pure; all rounding happens here so callers store
 * tidy numbers.
 */
export function calculateNutritionTarget(input: NutritionTargetInput): NutritionTargetResult {
  const reasonCodes: string[] = [];
  let warning: string | null = null;

  const bmr = calculateBmr(input);
  if (input.sex == null) reasonCodes.push("sex_neutral_bmr");

  const tdee = bmr * ACTIVITY_MULTIPLIERS[input.activityLevel];

  const dailyKcalFromRate = (Math.abs(input.goalRateKgPerWeek) * KCAL_PER_KG_BODYWEIGHT) / DAYS_PER_WEEK;
  let goalCalorieDelta = 0;
  if (input.goalDirection === "lose") goalCalorieDelta = -dailyKcalFromRate;
  else if (input.goalDirection === "gain") goalCalorieDelta = dailyKcalFromRate;

  const goalCalories = tdee + goalCalorieDelta;
  const floor = input.sex === "female" ? CALORIE_FLOOR_FEMALE : CALORIE_FLOOR_DEFAULT;

  const proteinG = (input.proteinGPerKg ?? DEFAULT_PROTEIN_G_PER_KG) * input.bodyweightKg;
  const fatG = (input.fatGPerKg ?? DEFAULT_FAT_G_PER_KG) * input.bodyweightKg;
  const proteinFatKcal = proteinG * KCAL_PER_G_PROTEIN + fatG * KCAL_PER_G_FAT;

  // Carbs fill the remainder. When protein and fat alone pass the calories
  // (very low calories relative to bodyweight), carbs are 0 and the calories
  // rise to match the macros. Only one of the two notes is ever true: raised
  // that far, the target no longer sits at the floor, and "floored at 1500
  // kcal" beside a target of 1,944 hid the note that says why carbs are 0.
  let calories = Math.max(goalCalories, floor);
  if (proteinFatKcal > calories) {
    calories = proteinFatKcal;
    warning = "Protein and fat alone meet the calorie target; carbs set to 0.";
    reasonCodes.push("carbs_clamped_zero");
  } else if (goalCalories < floor) {
    warning = `Calorie target floored at ${floor} kcal for safety.`;
    reasonCodes.push("calorie_floor_applied");
  }
  const carbG = (calories - proteinFatKcal) / KCAL_PER_G_CARB;

  const deltaSign = goalCalorieDelta >= 0 ? "+" : "";
  return {
    bmr: roundKcal(bmr),
    tdee: roundKcal(tdee),
    calories: roundKcal(calories),
    proteinG: round1(proteinG),
    carbG: round1(carbG),
    fatG: round1(fatG),
    goalCalorieDelta: roundKcal(goalCalorieDelta),
    reasonCodes,
    warning,
    explanation:
      `BMR ${roundKcal(bmr)} kcal (Mifflin–St Jeor), TDEE ${roundKcal(tdee)} kcal ` +
      `(×${ACTIVITY_MULTIPLIERS[input.activityLevel]}), goal ${deltaSign}${roundKcal(goalCalorieDelta)} kcal ` +
      `→ ${roundKcal(calories)} kcal. Protein ${round1(proteinG)}g + fat ${round1(fatG)}g ` +
      `anchored to ${input.bodyweightKg}kg; carbs ${round1(carbG)}g fill the remainder.`,
  };
}

// ---------------------------------------------------------------------------
// Feature B — training-aware effective target.
//
// The baseline carbs flex with training in three ways, each opt-in via config so
// an existing flat/periodised target is byte-for-byte unchanged until enabled:
//   • base load   — today's actual UTSS (the original single-day behaviour);
//   • recovery    — PAST: top up carbs (+ protein) after hard recent days so a
//                   light day inside a hard block stays fuelled for glycogen
//                   resynthesis and repair rather than snapping to baseline;
//   • pre-load    — FUTURE: bring carbs forward ahead of an imminent big planned
//                   session, and carb-load through taper / race week.
// Protein/fat stay anchored to bodyweight except for the recovery protein bump.
// ---------------------------------------------------------------------------

export type TrainingPhase = "early" | "build" | "peak" | "taper" | "race_week";

export interface PeriodizationConfig {
  enabled: boolean;
  /** UTSS at which the effective carbs equal the baseline carbs. */
  referenceUtss: number;
  /** Δ carb grams per +1 UTSS above the reference. */
  carbGramsPerUtss: number;
  // --- Adaptive (window-aware) knobs. All optional; omitted ⇒ that behaviour is
  //     off, so the single-day path stays identical to before. ---
  /** PAST: add carbs (+ protein) for recovery after hard recent days. */
  recoveryEnabled?: boolean;
  /** Extra protein, as a fraction of baseline protein, on a fully depleted
   *  recovery day (scaled by how depleted/fatigued the day actually is). */
  recoveryProteinBumpFrac?: number;
  /** FUTURE: Δ carb grams pre-loaded per +1 planned UTSS (above reference) for an
   *  upcoming session, proximity-weighted by 1/daysAhead. 0 / omitted ⇒ off. */
  preloadCarbGramsPerUtss?: number;
  /** How many days ahead an upcoming session pulls carbs forward (default 1). */
  preloadDaysAhead?: number;
  /** Enable taper damping + race-week carb-loading from the plan phase. */
  phaseAware?: boolean;
  /** Cap on the positive carb delta (g) so adjustments can't compound absurdly. */
  maxCarbDeltaG?: number;
  /**
   * Lower bound (kcal) load scaling may not cut the daily target below; a
   * baseline already under it is kept as set, never raised (C47). Omitted ⇒
   * {@link ABSOLUTE_CALORIE_FLOOR}. Supply the athlete's own per-sex floor where
   * it is known; a stored target row is not enough to derive it.
   */
  calorieFloor?: number;
}

/**
 * A small window of training context around a day: the day's own load, recent
 * ACTUAL load (for recovery), upcoming PLANNED load (for pre-loading), and the
 * fitness/fatigue/phase signals the load engine already computes. Pure callers
 * pass an empty window (see {@link effectiveTarget}) to get the single-day path.
 */
export interface TrainingLoadWindow {
  /**
   * The day's training load (UTSS), sessions planned for it and still to be
   * done included; 0 on a rest day.
   */
  dayUtss: number;
  /** The part of `dayUtss` that is only planned so far. Omitted ⇒ none. */
  plannedUtss?: number;
  /** Trailing actual daily UTSS (excluding today), for the recovery signal. */
  recentLoads: number[];
  /** Acute fatigue (7-day EWMA of UTSS); null before the first log. */
  acuteEwma: number | null;
  /** Chronic fitness (28-day EWMA of UTSS); null before the first log. */
  chronicEwma: number | null;
  /** Training Stress Balance / "Form" (chronic − acute); negative ⇒ fatigued. */
  tsb: number | null;
  /** Upcoming planned sessions within the pre-load horizon. */
  upcoming: { daysAhead: number; plannedUtss: number }[];
  /** Plan phase, when known, for taper / race-week behaviour. */
  phase: TrainingPhase | null;
  /** Days until the race, when a race date is set. */
  daysUntilRace: number | null;
}

export interface BaselineTarget {
  calories: number | null;
  proteinG: number | null;
  carbG: number | null;
  fatG: number | null;
}

export interface EffectiveTargetResult {
  calories: number | null;
  proteinG: number | null;
  carbG: number | null;
  fatG: number | null;
  /** Signed carb grams applied vs the baseline (post-floor/cap, so the UI note is
   *  honest). Equals baseLoadDeltaG + recoveryDeltaG + preloadDeltaG. */
  carbDeltaG: number;
  /** Component of carbDeltaG attributable to today's load. */
  baseLoadDeltaG: number;
  /** Component of carbDeltaG attributable to recovery from recent load. */
  recoveryDeltaG: number;
  /** Component of carbDeltaG attributable to pre-loading for upcoming load. */
  preloadDeltaG: number;
  /** Signed protein grams applied vs the baseline (recovery bump; 0 otherwise). */
  proteinDeltaG: number;
  /** True when the carb/calorie values were actually load-scaled. */
  scaled: boolean;
  /** Transparency: machine-readable drivers of the adjustment. */
  reasonCodes: string[];
  /** Transparency: a one-line human explanation of the adjustment. */
  explanation: string;
}

// --- Adaptive periodisation tuning (used only when the matching knob is on). ---
/** Default recovery protein bump: up to +15% of baseline protein when depleted. */
const DEFAULT_RECOVERY_PROTEIN_BUMP_FRAC = 0.15;
/** Fraction of the "missing" load (recent demand − today) whose carbs we replace
 *  on a recovery day — reusing the athlete's carb-per-UTSS slope so it stays
 *  calibrated to their baseline. */
const RECOVERY_CARB_FACTOR = 0.5;
/** Negative TSB at which fatigue's contribution to the recovery signal saturates. */
const TSB_FATIGUE_SCALE = 25;
/** Race-week carb-load added on top, as a fraction of baseline carbs. */
const RACE_WEEK_CARB_LOAD_FRAC = 0.25;
/** During taper, positive training-load carb deltas are damped by this factor. */
const TAPER_LOAD_DAMP = 0.85;
/**
 * During taper, the CUT for a light day is also damped — by half, the same
 * fraction `RECOVERY_CARB_FACTOR` already uses for "replace half of a load
 * gap's carbs". A taper reduces load on purpose while keeping glycogen topped
 * for race day; charging the full slope against every light taper day was the
 * carb-loading feature defeating itself one day at a time (audit M17, the
 * taper half — race week's floor-at-zero fixed the sharper case first).
 * Halved rather than floored to zero because a taper runs weeks, not days:
 * energy balance still matters over that horizon in a way race week's ~5 days
 * never did.
 */
const TAPER_NEGATIVE_LOAD_DAMP = 0.5;

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function signed(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`;
}

/** An empty window: only today's load is known (recovery/pre-load/phase off). */
export function singleDayWindow(dayUtss: number, plannedUtss = 0): TrainingLoadWindow {
  return {
    dayUtss,
    plannedUtss,
    recentLoads: [],
    acuteEwma: null,
    chronicEwma: null,
    tsb: null,
    upcoming: [],
    phase: null,
    daysUntilRace: null,
  };
}

/**
 * Scale a baseline target's carbs (and therefore calories) by a single day's
 * training load — the original, periodisation behaviour. Thin wrapper over
 * {@link effectiveTargetWindowed} with an empty window, so the two paths share
 * one implementation and the single-day result is unchanged.
 */
export function effectiveTarget(
  base: BaselineTarget,
  dayUtss: number,
  config: PeriodizationConfig,
): EffectiveTargetResult {
  return effectiveTargetWindowed(base, singleDayWindow(dayUtss), config);
}

/** Base load — today's actual demand vs the reference (the original single-day
 *  behaviour), damped during taper. Returns the "taper" reason when damping fires. */
function computeBaseLoad(
  window: TrainingLoadWindow,
  config: PeriodizationConfig,
  slope: number,
  reference: number,
): { raw: number; reason: string | null } {
  let raw = (window.dayUtss - reference) * slope;
  // Race week: training volume is DOWN by design, and that drop must not be
  // charged against the athlete's carbs — arriving glycogen-loaded is the entire
  // point of the week. Unfloored, this penalty could cancel the race-week load
  // outright: an athlete who had correctly rested all week (so no recovery
  // credit either) came out at 347.5 g against a 350 g baseline the day before
  // their race, and at a steeper carb-per-UTSS slope, 287.5 g — an 18% CUT
  // delivered by the carb-loading feature (audit M17).
  if (config.phaseAware && window.phase === "race_week" && raw < 0) {
    return { raw: 0, reason: null };
  }
  if (config.phaseAware && window.phase === "taper" && raw !== 0) {
    raw *= raw > 0 ? TAPER_LOAD_DAMP : TAPER_NEGATIVE_LOAD_DAMP;
    return { raw, reason: "taper" };
  }
  return { raw, reason: null };
}

/** Recovery (past) — replace glycogen + repair after hard recent days, plus an
 *  optional protein bump scaled by how depleted/fatigued the day is. */
function computeRecovery(
  window: TrainingLoadWindow,
  config: PeriodizationConfig,
  baseProteinG: number | null,
  slope: number,
  reference: number,
): { raw: number; proteinDeltaG: number; reason: string | null } {
  if (!config.recoveryEnabled) return { raw: 0, proteinDeltaG: 0, reason: null };
  const recentAvg = window.recentLoads.length
    ? mean(window.recentLoads)
    : window.acuteEwma ?? window.dayUtss;
  const recoveryGap = Math.max(0, recentAvg - window.dayUtss);
  const tsbFatigue =
    window.tsb != null && window.tsb < 0 ? clamp01(-window.tsb / TSB_FATIGUE_SCALE) : 0;
  const recoveryIntensity = clamp01(
    recoveryGap / Math.max(reference, recentAvg, 1) + tsbFatigue * 0.5,
  );
  const raw = recoveryGap * slope * RECOVERY_CARB_FACTOR;
  let proteinDeltaG = 0;
  if (baseProteinG != null) {
    const bumpFrac = config.recoveryProteinBumpFrac ?? DEFAULT_RECOVERY_PROTEIN_BUMP_FRAC;
    proteinDeltaG = round1(bumpFrac * baseProteinG * recoveryIntensity);
  }
  const reason = raw > 0 || proteinDeltaG > 0 ? "recovery_topup" : null;
  return { raw, proteinDeltaG, reason };
}

/** Pre-load (future) — fuel ahead of imminent big sessions (proximity-weighted) and
 *  carb-load through race week. Reasons returned in emit order: carb_preload, race_week. */
function computePreload(
  window: TrainingLoadWindow,
  config: PeriodizationConfig,
  baseCarbG: number,
  reference: number,
): { raw: number; reasons: string[] } {
  const reasons: string[] = [];
  let raw = 0;
  const preloadSlope = config.preloadCarbGramsPerUtss ?? 0;
  const horizon = config.preloadDaysAhead ?? 1;
  if (preloadSlope > 0) {
    for (const u of window.upcoming) {
      if (u.daysAhead < 1 || u.daysAhead > horizon) continue;
      const proximity = 1 / u.daysAhead; // the nearer the session, the more we load
      raw += Math.max(0, u.plannedUtss - reference) * preloadSlope * proximity;
    }
    if (raw > 0) reasons.push("carb_preload");
  }
  if (config.phaseAware && window.phase === "race_week") {
    raw += RACE_WEEK_CARB_LOAD_FRAC * baseCarbG;
    reasons.push("race_week");
  }
  return { raw, reasons };
}

/**
 * Training-aware effective target: blend today's load (base), recovery from
 * recent ACTUAL load (past), and pre-loading for upcoming PLANNED load + plan
 * phase (future) into a single carb delta, plus an optional recovery protein
 * bump. Pure and floored/capped; components always sum to the applied carb delta
 * so the UI breakdown is honest. Returns the baseline unchanged when
 * periodisation is off or there is no carb baseline to scale.
 */
export function effectiveTargetWindowed(
  base: BaselineTarget,
  window: TrainingLoadWindow,
  config: PeriodizationConfig,
): EffectiveTargetResult {
  if (!config.enabled || base.carbG == null) {
    return {
      calories: base.calories,
      proteinG: base.proteinG,
      carbG: base.carbG,
      fatG: base.fatG,
      carbDeltaG: 0,
      baseLoadDeltaG: 0,
      recoveryDeltaG: 0,
      preloadDeltaG: 0,
      proteinDeltaG: 0,
      scaled: false,
      reasonCodes: [],
      explanation: "Flat baseline target (no training-load periodisation applied).",
    };
  }

  const { referenceUtss: reference, carbGramsPerUtss: slope } = config;

  // Each window dimension contributes an un-scaled raw carb delta and its own
  // reason code(s); recovery also yields the protein bump.
  const baseLoad = computeBaseLoad(window, config, slope, reference);
  const recovery = computeRecovery(window, config, base.proteinG, slope, reference);
  const preload = computePreload(window, config, base.carbG, reference);
  const proteinDeltaG = recovery.proteinDeltaG;

  // Order matters: taper, recovery_topup, carb_preload, race_week, then the
  // post-combine capped/floored codes pushed below.
  const reasonCodes = [baseLoad.reason, recovery.reason, ...preload.reasons].filter(
    (r): r is string => r != null,
  );

  // Combine, floor carbs at 0, cap the positive addition, and keep the component
  // deltas summing to the applied total so the UI breakdown stays honest.
  const rawSum = baseLoad.raw + recovery.raw + preload.raw;
  const cap = config.maxCarbDeltaG ?? Number.POSITIVE_INFINITY;
  if (cap !== Number.POSITIVE_INFINITY && rawSum > cap) reasonCodes.push("carb_delta_capped");
  // Two lower bounds constrain how far the carb delta may go negative:
  //   - carbs themselves cannot go below zero;
  //   - the day's calories cannot fall below the safety floor. That floor was
  //     enforced when the baseline was created and then never re-checked here, so
  //     load-scaling could carry a 55 kg athlete's rest day to 1158 kcal — under
  //     the 1200 bound, with no warning and an empty reasonCodes array (audit C5).
  // Bounding the carb delta (rather than raising `calories` on its own) keeps the
  // returned calories and macros reconciled, since carbs are the lever used
  // throughout this function.
  //
  // The floor bound is capped at zero: it limits how far load scaling may CUT
  // the day, and never adds carbs. A baseline already under the floor (a manual
  // 1,000 kcal target) made it positive, so a zero adjustment reported
  // `effective_calorie_floor_applied` while leaving 1,000 kcal unchanged, and a
  // small one was inflated to reach 1,200. Such a day now keeps its own number
  // and is only held there on a cut. C47 (CODEBASE_ANALYSIS_2026-10-03)
  const zeroCarbBound = -base.carbG;
  const calorieFloorBound =
    base.calories == null
      ? Number.NEGATIVE_INFINITY
      : Math.min(
          0,
          ((config.calorieFloor ?? ABSOLUTE_CALORIE_FLOOR) -
            base.calories -
            proteinDeltaG * KCAL_PER_G_PROTEIN) /
            KCAL_PER_G_CARB,
        );

  const desiredDelta = Math.min(cap, rawSum);
  const appliedDelta = Math.max(Math.max(zeroCarbBound, calorieFloorBound), desiredDelta);
  if (appliedDelta > desiredDelta) {
    // Report whichever bound actually bound. The previous condition here was
    // inverted (`appliedDelta < rawSum && rawSum < 0`), so carbs could be floored
    // at zero with no transparency code emitted at all.
    reasonCodes.push(calorieFloorBound >= zeroCarbBound ? "effective_calorie_floor_applied" : "carbs_floored");
  }
  // A zero sum is components that cancel exactly (a light-day cut met by an
  // equal recovery + fuel-ahead top-up), never a bound: both bounds sit at or
  // below zero and the cap at or above it, so the applied delta is 0 = rawSum.
  // Nothing was scaled, so each component keeps its own value. Scaling by 0
  // here zeroed all three and reported the day as flat, unperiodised.
  // M-NEW-3 (MATHEMATICAL_AUDIT_2026-10-18)
  const scale = rawSum !== 0 ? appliedDelta / rawSum : 1;

  const baseLoadDeltaG = round1(baseLoad.raw * scale);
  const recoveryDeltaG = round1(recovery.raw * scale);
  const preloadDeltaG = round1(preload.raw * scale);
  const carbDeltaG = round1(baseLoadDeltaG + recoveryDeltaG + preloadDeltaG);
  const newCarbG = Math.max(0, round1(base.carbG + carbDeltaG));

  const carbCalDelta = carbDeltaG * KCAL_PER_G_CARB;
  const proteinCalDelta = proteinDeltaG * KCAL_PER_G_PROTEIN;

  return {
    calories:
      base.calories == null ? null : roundKcal(base.calories + carbCalDelta + proteinCalDelta),
    proteinG: base.proteinG == null ? null : round1(base.proteinG + proteinDeltaG),
    carbG: newCarbG,
    fatG: base.fatG,
    carbDeltaG,
    baseLoadDeltaG,
    recoveryDeltaG,
    preloadDeltaG,
    proteinDeltaG,
    scaled: true,
    reasonCodes,
    explanation: buildEffectiveTargetExplanation({
      carbDeltaG,
      baseLoadDeltaG,
      recoveryDeltaG,
      preloadDeltaG,
      proteinDeltaG,
      phase: window.phase,
      dayUtss: window.dayUtss,
      plannedUtss: window.plannedUtss ?? 0,
    }),
  };
}

/** The day's load as the explanation names it, saying how much is still to be done. */
function describeDayLoad(dayUtss: number, plannedUtss: number): string {
  if (plannedUtss <= 0) return `today's load (UTSS ${round1(dayUtss)})`;
  if (plannedUtss >= dayUtss) return `today's planned load (UTSS ${round1(dayUtss)})`;
  return `today's load (UTSS ${round1(dayUtss)}, ${round1(plannedUtss)} still planned)`;
}

function buildEffectiveTargetExplanation(d: {
  carbDeltaG: number;
  baseLoadDeltaG: number;
  recoveryDeltaG: number;
  preloadDeltaG: number;
  proteinDeltaG: number;
  phase: TrainingPhase | null;
  dayUtss: number;
  plannedUtss: number;
}): string {
  const parts: string[] = [
    `${describeDayLoad(d.dayUtss, d.plannedUtss)} ${signed(d.baseLoadDeltaG)}g`,
  ];
  if (d.recoveryDeltaG !== 0) parts.push(`recovery ${signed(d.recoveryDeltaG)}g`);
  if (d.preloadDeltaG !== 0) parts.push(`fuel-ahead ${signed(d.preloadDeltaG)}g`);
  if (d.proteinDeltaG !== 0) parts.push(`recovery protein ${signed(d.proteinDeltaG)}g`);
  const phaseNote = d.phase ? ` (${d.phase.replace("_", " ")})` : "";
  return `Carbs ${signed(d.carbDeltaG)}g vs baseline${phaseNote}: ${parts.join(", ")}.`;
}

/**
 * Lower bound on the periodisation reference load. Without it, a very small but
 * positive recent average (e.g. a deload week at 2-5 UTSS/day) yields an enormous
 * carb-per-UTSS slope, so a single normal training day would add hundreds of
 * grams of carbs. 25 ≈ a light-but-real daily training load.
 */
const MIN_REFERENCE_UTSS = 25;
/**
 * Stand-in daily load for an athlete with no training history yet. Named so it
 * cannot be mistaken for a measurement: it used to be a bare `50` inline, and
 * because the call site passed 0, EVERY athlete silently got it (audit C6).
 */
const ASSUMED_REFERENCE_UTSS = 50;

/** The persisted shape of a recommended periodisation config (see DB columns on
 *  nutrition_targets). The adaptive knobs default ON so enabling periodisation
 *  gives the full past+future-aware behaviour; the UI can still toggle each off. */
export interface DefaultPeriodizationConfig {
  referenceUtss: number;
  carbGramsPerUtss: number;
  recoveryEnabled: boolean;
  recoveryProteinBumpFrac: number;
  preloadCarbGramsPerUtss: number;
  preloadDaysAhead: number;
  phaseAware: boolean;
  maxCarbDeltaG: number;
  /**
   * Whether `referenceUtss` came from the athlete's own training history or is
   * the ASSUMED_REFERENCE_UTSS placeholder. The UI is expected to render this:
   * an assumed constant presented as personalisation is exactly what made C6
   * invisible for every athlete.
   */
  referenceBasis: "measured" | "assumed";
}

/**
 * Sensible periodisation defaults derived from a baseline target + the athlete's
 * typical daily load, computed where the target is created (the pure functions
 * above stay config-driven for testability). The slope is half-proportional so a
 * rest day (UTSS 0) keeps roughly half the baseline carbs rather than zero. The
 * reference is floored at MIN_REFERENCE_UTSS so a near-zero recent average can't
 * blow up the slope. The adaptive knobs (recovery / pre-load / phase) come on by
 * default with conservative magnitudes derived from the same baseline.
 */
export function defaultPeriodizationConfig(
  baselineCarbG: number,
  recentAvgDailyUtss: number | null,
): DefaultPeriodizationConfig {
  // `recentAvgDailyUtss` is the athlete's typical daily load — the 28-day
  // chronic EWMA. The only call site used to hardcode 0, so `rawReference`
  // always fell through to ASSUMED_REFERENCE_UTSS and every athlete got the
  // same 50 (audit C6). A real logged session measures ~10-30 UTSS in this
  // model, so a reference of 50 told most athletes to CUT carbs on days they
  // had actually trained: at 70 kg with a 351.5 g baseline, a UTSS-30 session
  // scored 281.5 g, i.e. −70 g on a training day.
  const hasRealLoad = recentAvgDailyUtss != null && recentAvgDailyUtss > 0;
  const rawReference = hasRealLoad ? recentAvgDailyUtss : ASSUMED_REFERENCE_UTSS;
  const referenceUtss = round1(Math.max(MIN_REFERENCE_UTSS, rawReference));
  const carbGramsPerUtss = round1((baselineCarbG / referenceUtss) * 0.5);
  return {
    referenceUtss,
    carbGramsPerUtss,
    recoveryEnabled: true,
    recoveryProteinBumpFrac: DEFAULT_RECOVERY_PROTEIN_BUMP_FRAC,
    // Pre-load a touch more gently than same-day load reacts.
    preloadCarbGramsPerUtss: round1(carbGramsPerUtss * 0.5),
    preloadDaysAhead: 1,
    phaseAware: true,
    // Cap the combined positive delta so carbs can't exceed ~1.75× baseline.
    maxCarbDeltaG: round1(baselineCarbG * 0.75),
    // Provenance, so the UI can say the reference is a placeholder rather than
    // presenting an assumed constant as the athlete's own calibration (the
    // root cause behind C6 and the rest of the fallback findings).
    referenceBasis: hasRealLoad ? "measured" : "assumed",
  };
}

/** The periodisation columns a target version stores (see `nutrition_targets`). */
export interface PeriodizationSettings {
  periodizationEnabled: boolean;
  referenceUtss: number | null;
  carbGramsPerUtss: number | null;
  recoveryEnabled: boolean;
  recoveryProteinBumpFrac: number | null;
  preloadCarbGramsPerUtss: number | null;
  preloadDaysAhead: number | null;
  phaseAware: boolean;
  maxCarbDeltaG: number | null;
}

/** A saved target version: its carb baseline and periodisation columns. */
export interface StoredPeriodization extends PeriodizationSettings {
  carbG: number | null;
}

/** What the new version should do; the numbers come from the current one. */
export interface PeriodizationChoice {
  carbG: number | null;
  periodize: boolean;
  recoveryEnabled: boolean;
  phaseAware: boolean;
}

/** new ÷ old carb baseline, or null when there is no old one to scale from. */
function baselineRatio(fromCarbG: number | null | undefined, toCarbG: number): number | null {
  return fromCarbG != null && fromCarbG > 0 ? toCarbG / fromCarbG : null;
}

/**
 * A knob derived from the carb baseline, re-based onto the new one. The
 * slope, the pre-load rate and the cap all scale with the baseline (see
 * defaultPeriodizationConfig), and copying them unchanged onto a new baseline
 * broke the model: cutting 400 g to 150 g kept a 400 g slope, so rest days
 * fell to 0 g and a UTSS-120 day rose to 430 g (2.9x the new baseline) where a
 * fresh config gives 75 g and 255 g. Scaling keeps any calibration the old
 * value carried. CL33 (CODEBASE_ANALYSIS_2026-10-03)
 */
function rebased(stored: number | null | undefined, ratio: number | null, fallback: number): number {
  if (stored == null || ratio == null) return fallback;
  return ratio === 1 ? stored : round1(stored * ratio);
}

/** Room for the one-decimal rounding a re-based knob went through. */
const REBASE_ROUNDING = 0.1 + 1e-9;

/**
 * Whether a saved version still scales from the ASSUMED_REFERENCE_UTSS
 * placeholder, saved while the athlete had no training history. It is not a
 * calibration, so a new version must not carry it forward as one.
 *
 * Read from the values themselves: neither targets editor lets the reference or
 * the rates be typed, so the placeholder with its own default rates is what a
 * save without history left. Rates that are not its defaults were chosen, and
 * stay. A measured average of exactly the placeholder reads the same, and is
 * then only measured again.
 */
export function usesAssumedReference(saved: StoredPeriodization | null): boolean {
  if (saved?.periodizationEnabled !== true) return false;
  if (saved.referenceUtss !== ASSUMED_REFERENCE_UTSS) return false;
  // With no baseline to compare against, the rates are not carried forward either.
  if (saved.carbG == null || saved.carbG <= 0) return true;
  const assumed = defaultPeriodizationConfig(saved.carbG, null);
  const isDefault = (rate: number | null, expected: number) =>
    rate == null || Math.abs(rate - expected) <= REBASE_ROUNDING;
  return (
    isDefault(saved.carbGramsPerUtss, assumed.carbGramsPerUtss) &&
    isDefault(saved.preloadCarbGramsPerUtss, assumed.preloadCarbGramsPerUtss)
  );
}

/**
 * The periodisation columns for a new target version: the athlete's choice,
 * with the current version's calibration carried forward (re-based onto the
 * new carb baseline) and the baseline's defaults where there is none. The
 * assumed reference is no calibration (usesAssumedReference): it gives way to
 * the athlete's own typical load, and the rates derived from it with it, as
 * soon as there is one. It used to be carried forward like a measured one, so
 * re-opening the editor after a few sessions, as it asks, changed nothing: an
 * athlete averaging 30 stayed on 50, and their average day read 280 g of a
 * 350 g baseline.
 *
 * Shared by the targets dialog and the onboarding fuelling step so both save
 * the same thing.
 */
export function nextPeriodizationSettings(
  current: StoredPeriodization | null,
  choice: PeriodizationChoice,
  recentAvgDailyUtss: number | null,
): PeriodizationSettings {
  // Periodisation only makes sense with a carb baseline to scale.
  const baselineCarbG = choice.periodize ? choice.carbG : null;
  if (baselineCarbG == null) {
    return {
      periodizationEnabled: false,
      referenceUtss: null,
      carbGramsPerUtss: null,
      recoveryEnabled: false,
      recoveryProteinBumpFrac: null,
      preloadCarbGramsPerUtss: null,
      preloadDaysAhead: null,
      phaseAware: false,
      maxCarbDeltaG: null,
    };
  }
  const cfg = defaultPeriodizationConfig(baselineCarbG, recentAvgDailyUtss);
  const ratio = baselineRatio(current?.carbG, baselineCarbG);
  // The rates that follow from the reference are carried forward only with it.
  const carried = usesAssumedReference(current) ? null : current;
  // The reference and slope are kept only from a version that was periodised.
  const calibrated = carried?.periodizationEnabled === true ? carried : null;
  const adaptive = choice.recoveryEnabled || choice.phaseAware;
  return {
    periodizationEnabled: true,
    referenceUtss: calibrated?.referenceUtss ?? cfg.referenceUtss,
    carbGramsPerUtss: rebased(calibrated?.carbGramsPerUtss, ratio, cfg.carbGramsPerUtss),
    recoveryEnabled: choice.recoveryEnabled,
    recoveryProteinBumpFrac: adaptive
      ? (current?.recoveryProteinBumpFrac ?? cfg.recoveryProteinBumpFrac)
      : null,
    preloadCarbGramsPerUtss: adaptive
      ? rebased(carried?.preloadCarbGramsPerUtss, ratio, cfg.preloadCarbGramsPerUtss)
      : null,
    preloadDaysAhead: adaptive ? (current?.preloadDaysAhead ?? cfg.preloadDaysAhead) : null,
    phaseAware: choice.phaseAware,
    maxCarbDeltaG: adaptive ? rebased(current?.maxCarbDeltaG, ratio, cfg.maxCarbDeltaG) : null,
  };
}

/**
 * The current version's periodisation as it stands, re-based onto a new carb
 * baseline: for a save that changes only the macros (the onboarding fuelling
 * step), which used to post bare macros and so wrote a version with
 * periodisation, recovery and phase-awareness off. CL20 (CODEBASE_ANALYSIS_2026-10-03)
 */
export function carryPeriodizationForward(
  current: StoredPeriodization,
  carbG: number | null,
): PeriodizationSettings {
  return nextPeriodizationSettings(
    current,
    {
      carbG,
      periodize: current.periodizationEnabled,
      recoveryEnabled: current.recoveryEnabled,
      phaseAware: current.phaseAware,
    },
    null,
  );
}
