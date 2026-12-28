/**
 * Pure energy-balance calculator (Phase 4 of the nutrition↔training
 * integration): the day's energy in (logged food) vs energy out, closing the
 * loop on the static-multiplier TDEE in `shared/nutritionTargets.ts`.
 *
 * Energy out prefers MEASURED training calories (Strava/Garmin populate
 * `workout_logs.calories`). To avoid double-counting, a measured day uses
 * BMR × sedentary multiplier (digestion + non-exercise daily living) PLUS the
 * measured workout calories — never the static activity multiplier, which
 * already bakes an assumed training volume into TDEE. Sessions without device
 * data fall back to that static estimate, clearly labelled.
 *
 * Browser-safe and DB-free, mirroring `shared/sessionFuellingTargets.ts`:
 * typed Input/Result, `reasonCodes` + `explanation`, no I/O. Guidance only.
 */

import {
  ACTIVITY_MULTIPLIERS,
  type ActivityLevel,
  type BmrSex,
  calculateBmr,
} from "./nutritionTargets";
import { DEFAULT_SESSION_DURATION_MIN } from "./sessionFuellingTargets";

export interface EnergyBalanceInput {
  /** The day's logged food calories (energy in). */
  intakeKcal: number;
  /** Summed measured workout calories for the day; null/≤0 = no measurement. */
  measuredActiveKcal: number | null;
  /** BMR profile; balance is omitted (null) when any of these are missing. */
  bodyweightKg: number | null;
  heightCm: number | null;
  ageYears: number | null;
  sex: BmrSex;
  /** Static activity level for the estimated path; null assumes moderate. */
  activityLevel: ActivityLevel | null;
  /**
   * Minutes of the day's logged sessions that carry no calories of their own;
   * 0 when each one does, or when none was logged.
   *
   * Without this the estimated path had no way to tell a REST day from a
   * training day whose calories simply had not synced, so it applied the
   * athlete's typical-day multiplier to both. For a `very_active` athlete that
   * attributed 1613 kcal of "training" to a day they did not train — more than
   * the 600 kcal the measured path credited for a real session, so syncing a
   * genuine workout made the app think they had burned 655 kcal LESS
   * (audit H14). And one measured session hid the others: a synced 180 kcal jog
   * beside a 90-minute session typed in by hand took the day from 3071 kcal out
   * to 2316. Omitted (undefined) preserves the old typical-day estimate for
   * callers that cannot supply it.
   */
  unmeasuredMinutes?: number;
}

export interface EnergyBalanceSummary {
  inKcal: number;
  outKcal: number;
  /** in − out: positive = surplus, negative = deficit. */
  balanceKcal: number;
  bmrKcal: number;
  /**
   * Training calories above DAILY LIVING — the same definition on both paths.
   * The estimated path used to report `tdee − bmr`, which folds in the
   * non-exercise living the measured path accounts for separately, so the two
   * numbers were not comparable (audit H14).
   */
  activeKcal: number;
  /** "measured" when every session's calories were; "estimated" when any had to be. */
  basis: "measured" | "estimated";
  reasonCodes: string[];
  explanation: string;
}

// The sedentary multiplier covers digestion + non-exercise daily living (NEAT),
// so measured workout calories stack on top without double-counting training.
const NEAT_MULTIPLIER = ACTIVITY_MULTIPLIERS.sedentary;

/** Stands in for an activity level the athlete has not set. */
const ASSUMED_ACTIVITY_LEVEL = "moderate";

function hasBmrInputs(
  input: EnergyBalanceInput,
): input is EnergyBalanceInput & { bodyweightKg: number; heightCm: number; ageYears: number } {
  return (
    input.bodyweightKg != null &&
    input.bodyweightKg > 0 &&
    input.heightCm != null &&
    input.heightCm > 0 &&
    input.ageYears != null &&
    input.ageYears > 0
  );
}

type EnergyOut = Pick<
  EnergyBalanceSummary,
  "outKcal" | "activeKcal" | "basis" | "reasonCodes" | "explanation"
>;

/**
 * How much of a typical day's training the sessions without calories stand for:
 * all of it from an hour up, less for less. A share, so ten minutes of mobility
 * beside a measured run adds ten minutes' worth and not a second training day.
 */
function unmeasuredShare(unmeasuredMinutes: number | undefined, measured: number): number {
  if (unmeasuredMinutes == null) return measured > 0 ? 0 : 1;
  return Math.min(1, Math.max(0, unmeasuredMinutes) / DEFAULT_SESSION_DURATION_MIN);
}

/** Daily living, plus the calories measured, plus an estimate for the sessions without any. */
function resolveEnergyOut(input: EnergyBalanceInput, bmr: number, measured: number): EnergyOut {
  const living = bmr * NEAT_MULTIPLIER;
  const share = unmeasuredShare(input.unmeasuredMinutes, measured);

  if (share === 0) {
    const activeKcal = Math.round(measured);
    const outKcal = Math.round(living + measured);
    if (measured > 0) {
      // Print the daily-living component as out − active so the stated equation
      // always sums exactly (raw-BMR math vs rounded display can differ by 1).
      return {
        outKcal,
        activeKcal,
        basis: "measured",
        reasonCodes: ["measured_active_kcal"],
        explanation:
          `Energy out = ${outKcal - activeKcal} kcal daily living (BMR × ${NEAT_MULTIPLIER}) + ` +
          `${activeKcal} kcal measured training = ${outKcal} kcal. Guidance only.`,
      };
    }
    // Nothing was logged, so nothing was trained. Applying the typical-day
    // multiplier here is what let a rest day out-burn a real session (H14).
    return {
      outKcal,
      activeKcal,
      basis: "estimated",
      reasonCodes: ["no_training_logged"],
      explanation:
        `Energy out = ${outKcal} kcal daily living (BMR ${Math.round(bmr)} kcal × ` +
        `${NEAT_MULTIPLIER}) + no training logged today. Guidance only.`,
    };
  }

  const reasonCodes = measured > 0 ? ["measured_active_kcal"] : [];
  if (input.activityLevel == null) reasonCodes.push("assumed_moderate_activity");
  reasonCodes.push("typical_day_activity_estimate");
  const level = input.activityLevel ?? ASSUMED_ACTIVITY_LEVEL;
  const multiplier = ACTIVITY_MULTIPLIERS[input.activityLevel ?? ASSUMED_ACTIVITY_LEVEL];
  // Above daily living, matching the measured path's definition — not above
  // BMR, which double-counted the non-exercise baseline (H14).
  const estimated = share * Math.max(0, bmr * multiplier - living);
  const activeKcal = Math.round(measured + estimated);
  const outKcal = Math.round(living + measured + estimated);
  const connect = "Connect Strava or Garmin for measured training calories. Guidance only.";

  if (measured === 0 && share === 1) {
    return {
      outKcal,
      activeKcal,
      basis: "estimated",
      reasonCodes,
      explanation:
        `Energy out = TDEE estimate ${outKcal} kcal (BMR ${Math.round(bmr)} kcal × ` +
        `${multiplier} ${level}) — your TYPICAL day, not today's ` +
        `session. ${connect}`,
    };
  }
  const measuredKcal = Math.round(measured);
  const measuredText = measured > 0 ? `${measuredKcal} kcal measured training + ` : "";
  return {
    outKcal,
    activeKcal,
    basis: "estimated",
    reasonCodes,
    explanation:
      `Energy out = ${outKcal - activeKcal} kcal daily living (BMR × ${NEAT_MULTIPLIER}) + ` +
      `${measuredText}${activeKcal - measuredKcal} kcal estimated, from your ${level} activity ` +
      `level, for training with no measured calories = ${outKcal} kcal. ${connect}`,
  };
}

/**
 * Derive the day's energy balance, or null when the profile can't support an
 * honest BMR (no bodyweight/height/age) — better no number than a wrong one.
 */
export function computeEnergyBalance(input: EnergyBalanceInput): EnergyBalanceSummary | null {
  if (!hasBmrInputs(input)) return null;

  const reasonCodes: string[] = [];
  if (input.sex == null) reasonCodes.push("sex_neutral_bmr");

  const bmr = calculateBmr({
    bodyweightKg: input.bodyweightKg,
    heightCm: input.heightCm,
    ageYears: input.ageYears,
    sex: input.sex,
  });

  const measured = Math.max(0, input.measuredActiveKcal ?? 0);
  const out = resolveEnergyOut(input, bmr, measured);
  reasonCodes.push(...out.reasonCodes);

  const inKcal = Math.round(Math.max(0, input.intakeKcal));
  return {
    inKcal,
    outKcal: out.outKcal,
    balanceKcal: inKcal - out.outKcal,
    bmrKcal: Math.round(bmr),
    activeKcal: out.activeKcal,
    basis: out.basis,
    reasonCodes,
    explanation: out.explanation,
  };
}
