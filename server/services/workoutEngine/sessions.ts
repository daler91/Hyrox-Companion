/**
 * What each non-lifting session of the week actually contains: the main set of
 * a threshold run at the athlete's own threshold pace, the long run at its
 * distance for that week, the easy runs that make up the rest of the week's
 * volume, and what a station or simulation day is built from.
 *
 * Paces come from the athlete's fitted zones when there are any; without them
 * every session is prescribed by effort instead, never by a made-up pace.
 */
import type { TrainingPhase } from "@shared/nutritionTargets";
import type { DistanceUnit } from "@shared/unitConversion";

import type { GoalLens } from "../ai/exerciseKnowledge";
import type { RunPaceZones, RunWeekTarget } from "./running";
import { offFeet, type SessionKind, type SkeletonSession } from "./weekSkeleton";

const KM_PER_MILE = 1.609344;
interface WarmUp {
  readonly before: string;
  readonly after: string;
  /** Warm-up plus cool-down around the quality work, in km. */
  readonly km: number;
}
const FULL_WARM_UP: WarmUp = { before: "15 min easy", after: "10 min easy", km: 3 };
/** For a week too small to spend 3 km on the way into each quality run. */
const SHORT_WARM_UP: WarmUp = { before: "10 min easy", after: "5 min easy", km: 2 };
/** The pace a timed rep is costed at when the athlete has no paces: 5:30/km. */
const DEFAULT_WORK_SEC_PER_KM = 330;
/** The same for easy running: 6:30/km. */
const DEFAULT_EASY_SEC_PER_KM = 390;
/** The easy run that ends a strength session in a week short of runs. */
export const RUN_FINISHER_TEXT = "a 15-20 min easy run";
const RUN_FINISHER_MIN = 17.5;
const MIN_EASY_RUN_KM = 3;
/** Each run is written to the half kilometre, so a week this close adds up. */
const WEEK_ROUNDING_KM = 0.5;

export interface SessionContext {
  readonly lens: GoalLens;
  readonly phase: TrainingPhase;
  readonly deload: boolean;
  readonly paces: RunPaceZones | null;
  readonly volume: RunWeekTarget | null;
  readonly distanceUnit: DistanceUnit;
  /** Every session of the week, so easy runs can split what the others leave. */
  readonly weekSessions: readonly SkeletonSession[];
  /** The peak's race rehearsal: a full simulation rather than the half one. */
  readonly fullSimulation?: boolean;
}

function paceClock(secondsPerKm: number, unit: DistanceUnit): string {
  const perUnit = unit === "miles" ? secondsPerKm * KM_PER_MILE : secondsPerKm;
  const total = Math.round(perUnit);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function paceSuffix(unit: DistanceUnit): string {
  return unit === "miles" ? "/mi" : "/km";
}

function paceText(secondsPerKm: number, unit: DistanceUnit): string {
  return `${paceClock(secondsPerKm, unit)}${paceSuffix(unit)}`;
}

/** "6:05-6:42/km": the fast end first, as a runner reads a range. */
function paceRange(fast: number, slow: number, unit: DistanceUnit): string {
  return `${paceClock(fast, unit)}-${paceClock(slow, unit)}${paceSuffix(unit)}`;
}

export function distanceText(km: number, unit: DistanceUnit): string {
  const value = unit === "miles" ? km / KM_PER_MILE : km;
  return `${Math.round(value * 2) / 2} ${unit === "miles" ? "mi" : "km"}`;
}

/** The pace line for the prompt: every zone, in the athlete's unit. */
export function describePaceZones(zones: RunPaceZones, unit: DistanceUnit): string {
  return [
    `easy ${paceRange(zones.easy.fast, zones.easy.slow, unit)}`,
    `steady ${paceText(zones.steady, unit)}`,
    `threshold ${paceText(zones.threshold, unit)}`,
    `intervals ${paceText(zones.interval, unit)}`,
    `reps ${paceText(zones.repetition, unit)}`,
  ].join(" · ");
}

type QualityZone = "steady" | "threshold" | "interval";

function zonePace(paces: RunPaceZones, zone: QualityZone): number {
  if (zone === "steady") return paces.steady;
  return zone === "threshold" ? paces.threshold : paces.interval;
}

function zoneOrEffort(ctx: SessionContext, zone: QualityZone, effort: string): string {
  return ctx.paces ? `@ ${paceText(zonePace(ctx.paces, zone), ctx.distanceUnit)}` : `@ ${effort}`;
}

function easyText(ctx: SessionContext): string {
  if (!ctx.paces) return "easy (conversational, RPE 3-4)";
  return `easy @ ${paceRange(ctx.paces.easy.fast, ctx.paces.easy.slow, ctx.distanceUnit)}`;
}

interface QualityShape {
  readonly reps: number;
  /** Minutes of work per rep, or metres when `meters` is set. */
  readonly amount: number;
  readonly meters?: boolean;
  readonly recovery: string;
}

const THRESHOLD_SHAPES: Readonly<Record<TrainingPhase, QualityShape>> = {
  early: { reps: 3, amount: 8, recovery: "2 min jog" },
  build: { reps: 3, amount: 10, recovery: "2 min jog" },
  peak: { reps: 2, amount: 15, recovery: "3 min jog" },
  taper: { reps: 2, amount: 8, recovery: "2 min jog" },
  race_week: { reps: 2, amount: 5, recovery: "2 min jog" },
};

const INTERVAL_SHAPES: Readonly<Record<TrainingPhase, QualityShape>> = {
  early: { reps: 8, amount: 400, meters: true, recovery: "90 s jog" },
  build: { reps: 5, amount: 1000, meters: true, recovery: "2-3 min jog" },
  peak: { reps: 6, amount: 1000, meters: true, recovery: "2 min jog" },
  taper: { reps: 4, amount: 800, meters: true, recovery: "2 min jog" },
  race_week: { reps: 4, amount: 400, meters: true, recovery: "90 s jog" },
};

/** HYROX intervals rehearse the race: 1 km repeats at race-run rhythm. */
const HYROX_INTERVAL_SHAPES: Readonly<Record<TrainingPhase, QualityShape>> = {
  early: { reps: 6, amount: 800, meters: true, recovery: "90 s walk" },
  build: { reps: 6, amount: 1000, meters: true, recovery: "75 s walk" },
  peak: { reps: 8, amount: 1000, meters: true, recovery: "60 s walk" },
  taper: { reps: 4, amount: 1000, meters: true, recovery: "90 s walk" },
  race_week: { reps: 3, amount: 1000, meters: true, recovery: "2 min walk" },
};

/** The phase's quality-run shape as written; a deload keeps the shape at about half its reps. */
function qualityShape(
  shapes: Readonly<Record<TrainingPhase, QualityShape>>,
  ctx: SessionContext,
): QualityShape {
  const shape = shapes[ctx.phase];
  return ctx.deload ? { ...shape, reps: Math.max(1, Math.ceil(shape.reps / 2)) } : shape;
}

function workKm(shape: QualityShape, secondsPerKm = DEFAULT_WORK_SEC_PER_KM): number {
  if (shape.meters) return (shape.reps * shape.amount) / 1000;
  return (shape.reps * shape.amount * 60) / secondsPerKm;
}

/** The week's quality runs, cut to what its volume holds. */
interface QualityRuns {
  readonly threshold: QualityShape;
  readonly interval: QualityShape;
  readonly warmUp: WarmUp;
}

function countOf(ctx: SessionContext, kind: SessionKind): number {
  return ctx.weekSessions.filter((session) => session.kind === kind).length;
}

function thresholdKm(runs: QualityRuns, ctx: SessionContext): number {
  return workKm(runs.threshold, ctx.paces?.threshold) + runs.warmUp.km;
}

function intervalKm(runs: QualityRuns): number {
  return workKm(runs.interval) + runs.warmUp.km;
}

/** Station work and simulations are part running, and a deload halves them. */
interface MixedSession {
  readonly text: string;
  /** What its runs add up to; the middle, when the text gives a range. */
  readonly runKm: number;
}

const STATION_DAY: Readonly<Record<TrainingPhase, MixedSession>> = {
  early: {
    text: "3-4 stations from the station doses, each straight after an 800 m run",
    runKm: 2.8,
  },
  build: { text: "4-5 stations from the station doses, a 1 km run before each", runKm: 4.5 },
  peak: {
    text: "4 stations at full race distance and race load, each straight off a 1 km run",
    runKm: 4,
  },
  taper: { text: "3-4 short station doses with 500 m runs between, stop fresh", runKm: 1.5 },
  race_week: { text: "2-3 station openers with 400 m runs between", runKm: 0.8 },
};

const SIMULATION: Readonly<Record<TrainingPhase, MixedSession>> = {
  early: { text: "4 x (1 km run + 1 station at race load), race order", runKm: 4 },
  build: { text: "4 x (1 km run + 1 station at race load), race order", runKm: 4 },
  peak: {
    text: "half simulation: 4 x (1 km run + 1 station at race load), race order",
    runKm: 4,
  },
  taper: { text: "mini simulation: 4 x (500 m run + half a station at race load)", runKm: 2 },
  race_week: { text: "no simulation — race week", runKm: 0 },
};
const FULL_SIMULATION: MixedSession = {
  text: "FULL race simulation: 8 x (1 km run + 1 station at race load) in race order, race pacing and transitions",
  runKm: 8,
};

function simulation(ctx: SessionContext): MixedSession {
  return ctx.fullSimulation && !ctx.deload ? FULL_SIMULATION : SIMULATION[ctx.phase];
}

/** The running inside the week's other work: between stations, and after the lifting. */
function mixedKm(ctx: SessionContext): number {
  const between =
    countOf(ctx, "stations") * STATION_DAY[ctx.phase].runKm +
    countOf(ctx, "simulation") * simulation(ctx).runKm;
  const easyPace = ctx.paces
    ? (ctx.paces.easy.fast + ctx.paces.easy.slow) / 2
    : DEFAULT_EASY_SEC_PER_KM;
  const finishers = ctx.weekSessions.filter((session) => session.runFinisher).length;
  return between * (ctx.deload ? 0.5 : 1) + (finishers * RUN_FINISHER_MIN * 60) / easyPace;
}

/** All the week's running but the easy runs, which split what it leaves. */
function fixedKm(runs: QualityRuns, ctx: SessionContext): number {
  return (
    countOf(ctx, "threshold_run") * thresholdKm(runs, ctx) +
    countOf(ctx, "interval_run") * intervalKm(runs) +
    countOf(ctx, "long_run") * (ctx.volume?.longRunKm ?? 0) +
    mixedKm(ctx)
  );
}

function fitsVolume(runs: QualityRuns, ctx: SessionContext): boolean {
  if (!ctx.volume) return true;
  const least = fixedKm(runs, ctx) + countOf(ctx, "easy_run") * MIN_EASY_RUN_KM;
  return least <= ctx.volume.weeklyKm + WEEK_ROUNDING_KM;
}

/**
 * The quality runs as large as the week's volume holds, and whether it holds
 * them at all. The written sizes suit a 20 km week; in a smaller one they took
 * no notice of it, so a beginner on 10 km a week, whose first week should be
 * 12, was written 20. Reps go first, to half the session at most, then the long
 * warm-up. Once the threshold run is the only one left it goes down to one rep.
 */
function fitQualityRuns(ctx: SessionContext): { runs: QualityRuns; fits: boolean } {
  const threshold = qualityShape(THRESHOLD_SHAPES, ctx);
  const interval = qualityShape(
    ctx.lens === "hyrox" ? HYROX_INTERVAL_SHAPES : INTERVAL_SHAPES,
    ctx,
  );
  const alone = countOf(ctx, "interval_run") + countOf(ctx, "easy_run") === 0;
  const cut = (shape: QualityShape, by: number, least: number): QualityShape => ({
    ...shape,
    reps: Math.max(least, shape.reps - by),
  });
  const half = (shape: QualityShape): number => Math.ceil(shape.reps / 2);

  let runs: QualityRuns = { threshold, interval, warmUp: FULL_WARM_UP };
  for (const warmUp of [FULL_WARM_UP, SHORT_WARM_UP]) {
    for (let by = 0; by < Math.max(threshold.reps, interval.reps); by++) {
      runs = {
        threshold: cut(threshold, by, alone ? 1 : half(threshold)),
        interval: cut(interval, by, half(interval)),
        warmUp,
      };
      if (fitsVolume(runs, ctx)) return { runs, fits: true };
    }
  }
  return { runs, fits: false };
}

/** What a week too full of running gives up, in order. */
const VOLUME_CUTS: readonly ((session: SkeletonSession) => SkeletonSession)[] = [
  (session) => (session.kind === "interval_run" ? offFeet(session) : session),
  (session) => (session.kind === "easy_run" ? offFeet(session) : session),
  (session) => (session.runFinisher ? { ...session, runFinisher: false } : session),
];

/**
 * The week with the runs its volume cannot hold, even cut down, taken off the
 * athlete's feet: the intervals first, then the easy runs, then the easy run
 * after the lifting. Each keeps its day, so the rhythm stands, and comes back as
 * the volume grows into it. The threshold and the long run always stay, and so
 * does the station work a HYROX plan is for.
 */
export function fitSessionsToVolume(ctx: SessionContext): readonly SkeletonSession[] {
  let sessions = ctx.weekSessions;
  for (const cut of VOLUME_CUTS) {
    if (fitQualityRuns({ ...ctx, weekSessions: sessions }).fits) break;
    sessions = sessions.map(cut);
  }
  return sessions;
}

function thresholdText(ctx: SessionContext): string {
  const { runs } = fitQualityRuns(ctx);
  const { reps, amount, recovery } = runs.threshold;
  const target = zoneOrEffort(ctx, "threshold", "threshold effort (RPE 7-8, comfortably hard)");
  const between = reps > 1 ? ` with ${recovery}` : "";
  const work = `${reps} x ${amount} min ${target}${between}`;
  return `${runs.warmUp.before}, ${work}, ${runs.warmUp.after} (~${distanceText(thresholdKm(runs, ctx), ctx.distanceUnit)})`;
}

function intervalText(ctx: SessionContext): string {
  const { runs } = fitQualityRuns(ctx);
  const { reps, amount, recovery } = runs.interval;
  const target =
    ctx.lens === "hyrox"
      ? zoneOrEffort(ctx, "steady", "race-run effort (RPE 7-8)")
      : zoneOrEffort(ctx, "interval", "5K effort (RPE 8-9)");
  return `${runs.warmUp.before}, ${reps} x ${amount} m ${target} with ${recovery}, ${runs.warmUp.after} (~${distanceText(intervalKm(runs), ctx.distanceUnit)})`;
}

function longRunText(ctx: SessionContext): string {
  const km = ctx.volume?.longRunKm ?? 0;
  const distance = km > 0 ? `${distanceText(km, ctx.distanceUnit)} ` : "";
  const finish =
    ctx.phase === "peak" && ctx.lens === "running" && !ctx.deload
      ? `, last 15 min ${zoneOrEffort(ctx, "steady", "steady effort (RPE 6)")}`
      : "";
  return `${distance}${easyText(ctx)}${finish}`;
}

/** Deloads keep the session's shape at about half its work. */
const DELOAD_NOTE = " — deload: about half the usual work";

const CONDITIONING: Readonly<Record<GoalLens, string>> = {
  strength:
    "15-20 min low-impact intervals (bike, rower or sled), RPE 7-8 — short, so it never blunts the lifting",
  hybrid: "20-30 min mixed intervals (bike, row, ski, carries), RPE 7-8",
  hyrox: "20-30 min mixed intervals (ski, row, wall balls, carries), RPE 7-8",
  running: "20 min low-impact intervals (bike or rower), RPE 7",
  weight_loss: "25-35 min circuit or intervals (bike, row, kettlebell, bodyweight), RPE 7-8",
  general: "20-30 min circuit or intervals (bike, row, kettlebell, bodyweight), RPE 7",
};

function easyRunText(ctx: SessionContext): string {
  const easyRuns = countOf(ctx, "easy_run");
  if (!ctx.volume || easyRuns === 0) return `30-40 min ${easyText(ctx)}`;
  const left = ctx.volume.weeklyKm - fixedKm(fitQualityRuns(ctx).runs, ctx);
  const km = Math.max(MIN_EASY_RUN_KM, left / easyRuns);
  return `${distanceText(km, ctx.distanceUnit)} ${easyText(ctx)}`;
}

function withDeload(text: string, ctx: SessionContext): string {
  return ctx.deload ? `${text}${DELOAD_NOTE}` : text;
}

function runPaceSuffix(ctx: SessionContext): string {
  return ctx.paces ? `, runs ${zoneOrEffort(ctx, "steady", "")}` : "";
}

/** One line describing the session's content, or null for strength (the lift targets say it). */
export function describeSession(kind: SessionKind, ctx: SessionContext): string | null {
  switch (kind) {
    case "strength":
      return null;
    case "threshold_run":
      return thresholdText(ctx);
    case "interval_run":
      return intervalText(ctx);
    case "long_run":
      return longRunText(ctx);
    case "easy_run":
      return easyRunText(ctx);
    case "stations":
      return withDeload(`${STATION_DAY[ctx.phase].text}${runPaceSuffix(ctx)}`, ctx);
    case "simulation":
      return withDeload(`${simulation(ctx).text}${runPaceSuffix(ctx)}`, ctx);
    case "conditioning":
      return withDeload(CONDITIONING[ctx.lens], ctx);
    case "easy_cardio":
      // In a plan with a weekly running volume it stands in for a run that did not fit.
      if (ctx.volume) {
        return "30-40 min easy aerobic off your feet (bike, row or swim), conversational — not a run: this week's running is spent on the other sessions";
      }
      return "30-45 min easy aerobic (bike, row, incline walk or easy run), conversational";
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}
