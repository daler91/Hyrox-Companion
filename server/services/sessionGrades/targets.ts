/**
 * What "easy" and "threshold" mean for this athlete on this day: the heart-rate
 * bands and paces a run is graded against.
 *
 * Heart rate comes from the app's own zone model (trainingLoad/hrModel.ts,
 * Karvonen %HRR on measured or age-estimated max HR) so a grade never
 * disagrees with the zone the rest of the app shows. An athlete on the MAF
 * method is graded against their MAF ceiling instead of Z2 — it is the number
 * they are actually training to.
 *
 * Pace comes from the most specific source available: a pace written in the
 * plan day itself, then the plan's engine fitness (VDOT), then paces fitted to
 * the athlete's recent runs. Pure: the caller loads the inputs.
 */
import type { SessionGradeTargets } from "@shared/schema";
import type { SessionGradeIntent } from "@shared/sessionIntent";
import { writtenSteps } from "@shared/sessionTextDuration";

import { hrZoneBoundaries } from "../trainingLoad/hrModel";
import type { AthleteLoadContext } from "../trainingLoad/types";
import { readWrittenPaces } from "../workoutEngine/paceRewrite";
import { EASY_FAST, EASY_SLOW, paceAtFraction, type RunPaceZones, THRESHOLD } from "../workoutEngine/running";
import { MAX_PLAUSIBLE_PACE_S_PER_KM, MIN_PLAUSIBLE_PACE_S_PER_KM } from "./constants";

export interface TargetInputs {
  readonly intent: SessionGradeIntent;
  readonly athlete: AthleteLoadContext;
  /** The athlete's MAF ceiling when they train by the MAF method, else null. */
  readonly mafCeilingHr: number | null;
  /** The plan day's prescription text. */
  readonly planText: string;
  /** `training_plans.engine_state.runVdot`, when the engine generated the plan. */
  readonly engineVdot: number | null;
  /** Paces fitted to the athlete's runs before this one (loaded only when needed). */
  readonly historyZones: RunPaceZones | null;
}

/** A written single pace doubles as both ends of an easy range, give or take this much. */
const SINGLE_EASY_PACE_SPREAD = 0.08;

function plausible(secondsPerKm: number): boolean {
  return secondsPerKm >= MIN_PLAUSIBLE_PACE_S_PER_KM && secondsPerKm <= MAX_PLAUSIBLE_PACE_S_PER_KM;
}

function midpoint(pace: readonly number[]): number {
  return pace.reduce((sum, value) => sum + value, 0) / Math.max(1, pace.length);
}

function writtenPaces(text: string): number[][] {
  return readWrittenPaces(text)
    .map(({ secondsPerKm }) => [...secondsPerKm])
    .filter((pace) => pace.length > 0 && pace.every(plausible));
}

/** Leg-speed work by name. Plural only: "relaxed stride" is a cue on the work itself. */
const LEG_SPEED = /\b(?:strides|sprints|accelerations|pick-?ups)\b/;
/** "4 x 20s", "6 x 100 m": how long or how far each repeat is. Never minutes or miles. */
const REP = /\d x (\d{1,4}) ?("|s(?:ec|\b)|m(?!i))/;
/** Reps shorter than this are leg speed, whatever they are called. */
const MIN_THRESHOLD_REP_S = 45;
/** Under this, "3 x 10m" is somebody's ten minutes, not a ten-metre rep. */
const MIN_REP_METRES = 50;
/** An easy step's own words, straight before the pace: "15 min easy @ 6:05/km". */
const EASY_BEFORE_PACE = /\b(?:easy|warm[- ]?up|cool[- ]?down)\b.{0,12}$/;

/** How long one rep of the step takes at `secondsPerKm`, or null when it is not in short reps. */
function shortRepSeconds(step: string, secondsPerKm: number): number | null {
  const [, amount, unit] = REP.exec(step) ?? [];
  if (!amount) return null;
  const size = Number(amount);
  if (unit !== "m") return size;
  return size < MIN_REP_METRES ? null : (size * secondsPerKm) / 1000;
}

function isLegSpeed(step: string, secondsPerKm: number): boolean {
  if (LEG_SPEED.test(step)) return true;
  const rep = shortRepSeconds(step, secondsPerKm);
  return rep !== null && rep < MIN_THRESHOLD_REP_S;
}

/**
 * The pace of the day's work: the fastest one written, leaving out strides and
 * the easy running around it. "3 x 10 min @ 4:52/km, 4 x 20s strides at
 * 3:30/km" was graded against the strides, so a session run exactly as written
 * read as far too slow. With the strides gone the warm-up's pace must not
 * stand in for a threshold the text gives no pace for, either; null then, and
 * the athlete's own fitness answers instead.
 */
function writtenThresholdPace(text: string): number | null {
  const paces = writtenSteps(text).flatMap((step) =>
    readWrittenPaces(step)
      .filter(({ start }) => !EASY_BEFORE_PACE.test(step.slice(0, start)))
      .filter(({ secondsPerKm }) => secondsPerKm.every(plausible))
      .map(({ secondsPerKm }) => midpoint(secondsPerKm))
      .filter((pace) => !isLegSpeed(step, pace)),
  );
  return paces.length > 0 ? Math.min(...paces) : null;
}

/** The slowest range the day prescribes — the easy running, not a long run's finish or strides. */
function writtenEasyPace(text: string): { fast: number; slow: number } | null {
  const slowest = writtenPaces(text).reduce<number[] | null>(
    (best, pace) => (best === null || midpoint(pace) > midpoint(best) ? pace : best),
    null,
  );
  if (!slowest) return null;
  const fast = Math.min(...slowest);
  const slow = Math.max(...slowest);
  return fast === slow ? { fast, slow: fast * (1 + SINGLE_EASY_PACE_SPREAD) } : { fast, slow };
}

function paceTargets(inputs: TargetInputs): Pick<SessionGradeTargets, "easyPace" | "thresholdPace" | "paceSource"> {
  if (inputs.intent === "threshold") {
    const written = writtenThresholdPace(inputs.planText);
    if (written !== null) return { easyPace: null, thresholdPace: written, paceSource: "plan" };
    if (inputs.engineVdot) {
      return { easyPace: null, thresholdPace: paceAtFraction(inputs.engineVdot, THRESHOLD), paceSource: "engine" };
    }
    if (inputs.historyZones) {
      return { easyPace: null, thresholdPace: inputs.historyZones.threshold, paceSource: "history" };
    }
    return { easyPace: null, thresholdPace: null, paceSource: null };
  }
  const written = writtenEasyPace(inputs.planText);
  if (written) return { easyPace: written, thresholdPace: null, paceSource: "plan" };
  if (inputs.engineVdot) {
    return {
      easyPace: {
        fast: paceAtFraction(inputs.engineVdot, EASY_FAST),
        slow: paceAtFraction(inputs.engineVdot, EASY_SLOW),
      },
      thresholdPace: null,
      paceSource: "engine",
    };
  }
  if (inputs.historyZones) {
    return { easyPace: { ...inputs.historyZones.easy }, thresholdPace: null, paceSource: "history" };
  }
  return { easyPace: null, thresholdPace: null, paceSource: null };
}

export function resolveGradeTargets(inputs: TargetInputs): SessionGradeTargets {
  const zones = hrZoneBoundaries(inputs.athlete);
  const z2 = zones.at(1);
  const z4 = zones.at(3);
  const z5 = zones.at(4);
  const measured = (inputs.athlete.maxHr ?? 0) > 0;
  const maf = inputs.intent === "easy" && inputs.mafCeilingHr !== null && inputs.mafCeilingHr > 0;

  let hrBasis: SessionGradeTargets["hrBasis"] = null;
  if (maf) hrBasis = "maf";
  else if (zones.length > 0) hrBasis = measured ? "measured" : "age_estimated";

  return {
    easyCeilingHr: maf ? inputs.mafCeilingHr : (z2?.maxHr ?? null),
    thresholdHr: z4 ? { min: z4.minHr, max: z4.maxHr } : null,
    z5FloorHr: z5?.minHr ?? null,
    hrBasis,
    ...paceTargets(inputs),
  };
}

/** Whether the intent has anything at all to be graded against. */
export function hasTargets(intent: SessionGradeIntent, targets: SessionGradeTargets): boolean {
  if (intent === "easy") return targets.easyCeilingHr !== null || targets.easyPace !== null;
  return targets.thresholdHr !== null || targets.thresholdPace !== null;
}
