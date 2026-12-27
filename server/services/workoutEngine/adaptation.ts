/**
 * Adapting a plan to what the athlete actually did.
 *
 * A generated plan is a forecast. Every logged session is evidence against it,
 * and this module turns that evidence into changes to the sessions still to
 * come — the part of coaching that happens between the sessions, the way a
 * coach reads a training log:
 *
 *   - Beat the prescription (more reps, more load)  → the lift's upcoming loads
 *     rise by what the session showed, at most 5% per session.
 *   - Met it but it felt easy (session RPE ≤ 6)     → one step up.
 *   - Met it but it was a grind (session RPE ≥ 9)   → hold: the next session
 *     repeats the load instead of climbing, then progression resumes.
 *   - Fell short                                   → hold at the missed load.
 *   - Fell short of the SAME prescription twice     → deload 10% and rebuild —
 *     the rule the workout detail's "Next" chip applies (shared/progression.ts),
 *     so the chip and the plan never disagree.
 *   - A light day or a deload week's session        → read as what it is
 *     (./exposures.ts). Feeling easy or going past its prescription is what an
 *     easier session does, so neither raises the plan. A light day that went
 *     badly holds the light days, not the heavy ones; a deload that did sends
 *     the lift back to the load it eased off from.
 *   - A run that is a new best effort               → every written pace in the
 *     plan moves to the new fitness (paceRewrite.ts), one step a week when it
 *     is further than one step away, and once the athlete is fresh when they
 *     were tired on the day.
 *   - A session that never happened (missed, skipped) → each lift in it picks
 *     up from the step that was missed instead of jumping past it, and the
 *     hold is taken back if the session returns (folded into another day, or
 *     logged late). See ./missedSessions.ts.
 *
 * Guardrails, because an adaptation that hurts someone is worse than none:
 * nothing rises while the load governor reports fatigue or inside a taper or
 * race week; a hold or deload only ever lowers weights; one unusual session
 * moves loads by at most +5% / -10%, and one pass raises a load by at most
 * +5% however many logs it adapts; each logged workout is applied once
 * (tracked in the plan's engine state); and days the load governor already
 * rewrote this pass are left alone.
 *
 * Pure: the caller loads the history and the upcoming days and persists the
 * result (coachService). Deterministic: the same inputs give the same plan.
 *
 * The rules that read a log, a break and a run live here; applying a decision
 * to the upcoming sessions is ./adaptationWorking.ts, and the inputs and
 * outputs are ./adaptationTypes.ts (re-exported below).
 */
import { addDaysToISODate, dayDiff } from "@shared/dateUtils";
import { epley, previousAtThisLoad, unmetPrescription } from "@shared/progression";
import type { CoachNoteInputs, PlanEngineState } from "@shared/schema";
import type { WeightUnit } from "@shared/unitConversion";

import type {
  AdaptablePlanSet,
  AdaptationInput,
  AdaptationLog,
  AdaptationResult,
  AdaptationSet,
  DayAdaptation,
  SetLoadUpdate,
} from "./adaptationTypes";
import {
  type ApplyContext,
  applyDecision,
  type Decision,
  exerciseLabel,
  inUnit,
  isAdaptableSet,
  LOAD_HORIZON_DAYS,
  loggedLift,
  type LoggedSession,
  MAX_RAISE,
  setsOf,
  storedRunDistance,
  toWorkingDay,
  weekdayName,
  type WorkingDay,
} from "./adaptationWorking";
import { type LiftExposure, type LiftExposures, readExposures } from "./exposures";
import { ASSUMED_RIR, implementFor, liftKey } from "./loadMath";
import { holdMissedSessions, openMissRecord } from "./missedSessions";
import { rescalePaces } from "./paceRewrite";
import { buildRunPaceZones, collectRunEfforts, paceAtFraction, type RunEffort } from "./running";

export type {
  AdaptablePlanDay,
  AdaptablePlanSet,
  AdaptationInput,
  AdaptationLog,
  AdaptationResult,
  AdaptationSet,
  DayAdaptation,
  MissedPlanSession,
  MissedSessionKind,
  ProgressionChange,
  ProgressionChangeKind,
  SetLoadUpdate,
} from "./adaptationTypes";
export { LOAD_HORIZON_DAYS } from "./adaptationWorking";
export {
  describeMissHolds,
  MISSED_SESSION_WINDOW_DAYS,
  type MissFollowOn,
  missKey,
  previewMissHolds,
  standingMissHolds,
} from "./missedSessions";

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Only logs this recent are adapted: an old session says little about next week. */
export const ADAPTATION_WINDOW_DAYS = 10;
/** Surplus below this is noise, not a reason to move the plan. */
const MIN_SURPLUS = 0.02;
const EASY_SESSION_RAISE = 0.025;
const EASY_SESSION_RPE = 6;
const HARD_SESSION_RPE = 9;
const DELOAD_FRACTION = 0.1;
/** A new best must beat the plan's VDOT by this much before paces move. */
const MIN_VDOT_GAIN = 0.5;
/** And one pass moves paces by at most this much fitness. */
const MAX_VDOT_GAIN_FRACTION = 0.06;
/** What one step leaves of a best waits this long for the next one. */
const PACE_STEP_DAYS = 7;
const MAX_ADAPTED_LOG_IDS = 200;
/** A lift not trained for this long (and for twice its usual spacing) eases back in. */
const BREAK_DAYS = 14;
/** Beyond the first two weeks off, the return load drops this much per week off... */
const DETRAINING_PER_WEEK = 0.025;
/** ...down to at most this much below the last session. */
const MAX_DETRAINING = 0.1;
/** Only lifts trained regularly: a rarely rotated accessory has no habit to break. */
const MIN_SESSIONS_FOR_BREAK = 3;
const RATIONALE_MAX = 400;

// ---------------------------------------------------------------------------
// Reading a logged session
// ---------------------------------------------------------------------------

function describePerformed(sets: readonly AdaptationSet[], unit: WeightUnit): string {
  const weights = sets.map((set) => inUnit(set.weight ?? 0, set, unit));
  const reps = sets.map((set) => set.reps ?? 0);
  const top = Math.max(...weights);
  if (weights.every((weight) => weight === top) && reps.every((rep) => rep === reps[0])) {
    return `${sets.length}x${reps[0]} @ ${top} ${unit}`;
  }
  return `${top} ${unit} x ${reps.join(", ")}`;
}

/** The session's uniform prescription, in the athlete's unit, when it had one. */
function prescriptionOf(
  sets: readonly AdaptationSet[],
  unit: WeightUnit,
): { reps: number; weight: number; text: string } | null {
  const first = sets.at(0);
  if (first?.plannedReps == null || first.plannedWeight == null) return null;
  const uniform = sets.every(
    (set) => set.plannedReps === first.plannedReps && set.plannedWeight === first.plannedWeight,
  );
  if (!uniform || first.plannedWeight <= 0) return null;
  const weight = inUnit(first.plannedWeight, first, unit);
  return {
    reps: first.plannedReps,
    weight,
    text: `${sets.length}x${first.plannedReps} @ ${weight} ${unit}`,
  };
}

function bestE1rm(sets: readonly AdaptationSet[], unit: WeightUnit): number {
  return Math.max(
    ...sets.map((set) => epley(inUnit(set.weight ?? 0, set, unit), (set.reps ?? 0) + ASSUMED_RIR)),
  );
}

/** A logged session of a lift, and what it is read against. */
interface ReadSession {
  readonly session: LoggedSession;
  /** The last session before it at about the same load (previousAtThisLoad). */
  readonly previous: readonly AdaptationSet[] | null;
  /** What the plan meant it to be; undefined for a session the plan can't place. */
  readonly exposure: LiftExposure | undefined;
}

/** The lift a decision speaks of: a light day only speaks for the light days. */
function subjectOf({ session, exposure }: ReadSession): string {
  const label = exerciseLabel(session.exercise);
  return exposure?.light ? `${label}'s lighter day` : label;
}

/**
 * A deload that went badly. Its load says nothing about the weeks after it,
 * which return to the working load: holding them at the deload's would take
 * 12% off them. They repeat the load the deload eased off from instead of
 * climbing past it. With no such load on record there is nothing to hold at.
 */
function holdAfterDeload(read: ReadSession, what: string, unit: WeightUnit): Decision {
  const step = read.exposure?.step;
  if (!step) return { kind: "none" };
  return {
    kind: "cap",
    load: step.load,
    reps: step.reps,
    deload: false,
    reason: `${what} in a deload week, so ${subjectOf(read)} goes back to ${step.load} ${unit} before it climbs`,
  };
}

function decideMissed(read: ReadSession, unit: WeightUnit): Decision | null {
  const { session, previous, exposure } = read;
  const unmet = unmetPrescription(session.sets);
  if (!unmet) return null;
  const first = session.sets[0];
  const load = inUnit(unmet.weight, first, unit);
  const planned = `${session.sets.length}x${unmet.reps} @ ${load} ${unit}`;
  const day = weekdayName(session.log.date);
  const reps = session.sets.map((set) => set.reps ?? 0).join(", ");
  if (exposure?.deload) {
    return holdAfterDeload(read, `${day}'s ${planned} fell short (${reps})`, unit);
  }
  const previousUnmet = previous ? unmetPrescription(previous) : null;
  if (previousUnmet?.reps === unmet.reps && previousUnmet.weight === unmet.weight) {
    return {
      kind: "cap",
      load: load * (1 - DELOAD_FRACTION),
      reps: unmet.reps,
      deload: true,
      reason: `${planned} was missed twice in a row, so ${subjectOf(read)} steps back 10% to rebuild`,
    };
  }
  return {
    kind: "cap",
    load,
    reps: unmet.reps,
    deload: false,
    reason: `${day}'s ${planned} fell short (${reps}), so ${subjectOf(read)} repeats that load before it climbs again`,
  };
}

/**
 * What one logged session says about the lift's upcoming sessions. Ad-hoc
 * work (nothing prescribed) can only pull the plan UP to what it showed — a
 * light session the athlete chose is not evidence of weakness. Nor is one the
 * plan made easier evidence of strength: it counts for as much as ad-hoc work
 * would, and only once it is ahead of the working sessions.
 */
function decide(read: ReadSession, unit: WeightUnit): Decision {
  const { session, exposure } = read;
  const missed = decideMissed(read, unit);
  if (missed) return missed;

  const performed = describePerformed(session.sets, unit);
  const prescription = prescriptionOf(session.sets, unit);
  const catchUp: Decision = { kind: "catch_up", e1rm: bestE1rm(session.sets, unit), performed };
  if (!prescription) return catchUp;

  const day = weekdayName(session.log.date);
  const label = exerciseLabel(session.exercise);
  const rpe = session.log.rpe ?? null;
  if (rpe != null && rpe >= HARD_SESSION_RPE) {
    const what = `${day}'s ${prescription.text} felt very hard (RPE ${rpe})`;
    if (exposure?.deload) return holdAfterDeload(read, what, unit);
    return {
      kind: "cap",
      load: prescription.weight,
      reps: prescription.reps,
      deload: false,
      reason: `${what}, so ${subjectOf(read)} repeats that load before it climbs`,
    };
  }
  // Prescribed at about RPE 6, so an easy session is one that went to plan.
  if (exposure?.light || exposure?.deload) return catchUp;
  const surplus =
    bestE1rm(session.sets, unit) / epley(prescription.weight, prescription.reps + ASSUMED_RIR);
  if (surplus >= 1 + MIN_SURPLUS) {
    return {
      kind: "raise",
      factor: Math.min(1 + MAX_RAISE, surplus),
      reason: `${day}'s ${performed} beat the planned ${prescription.text} — ${label} now builds from what you did`,
    };
  }
  if (rpe != null && rpe <= EASY_SESSION_RPE) {
    return {
      kind: "raise",
      factor: 1 + EASY_SESSION_RAISE,
      reason: `${day}'s ${prescription.text} felt easy (RPE ${rpe}) — ${label} takes a step up`,
    };
  }
  return { kind: "none" };
}

// ---------------------------------------------------------------------------
// Returning from a break
// ---------------------------------------------------------------------------

interface LiftHistory {
  /** Session dates, oldest first. */
  readonly dates: string[];
  /** The last working session's top set, in the athlete's unit. */
  readonly lastLoad: number;
  readonly lastReps: number;
  /** An easier session (a light day, a deload) came after that one. */
  readonly easedSince: boolean;
}

/** A session's heaviest set, the first of equals; undefined for no sets. */
function heaviestSet(sets: readonly AdaptationSet[], unit: WeightUnit): AdaptationSet | undefined {
  return sets.reduce<AdaptationSet | undefined>(
    (best, set) =>
      best && inUnit(best.weight ?? 0, best, unit) >= inUnit(set.weight ?? 0, set, unit)
        ? best
        : set,
    undefined,
  );
}

/**
 * Each lift's sessions, and where the athlete left it: the last session that
 * was not a light day or a deload, which would otherwise bring the heavy day
 * back at the light one's load. All of them easier, it is the last one.
 */
function liftHistories(
  sets: readonly AdaptationSet[],
  exposures: LiftExposures,
  unit: WeightUnit,
): Map<string, LiftHistory> {
  const byExercise = new Map<string, Map<string, AdaptationSet[]>>();
  for (const set of sets) {
    const lift = loggedLift(set);
    if (lift == null || !isAdaptableSet(set) || implementFor(set.exerciseName) === "bodyweight") {
      continue;
    }
    const sessions = byExercise.get(lift) ?? new Map<string, AdaptationSet[]>();
    const key = `${set.date}|${set.workoutLogId}`;
    sessions.set(key, [...(sessions.get(key) ?? []), set]);
    byExercise.set(lift, sessions);
  }
  const histories = new Map<string, LiftHistory>();
  for (const [exercise, sessions] of byExercise) {
    const keys = [...sessions.keys()].sort((a, b) => a.localeCompare(b));
    const logIdOf = (key: string): string => key.slice("YYYY-MM-DD|".length);
    const lastKey = keys.at(-1);
    const workingKey =
      keys.findLast((key) => !exposures.isEased(exercise, logIdOf(key))) ?? lastKey;
    const top = heaviestSet(
      (workingKey == null ? undefined : sessions.get(workingKey)) ?? [],
      unit,
    );
    if (!top) continue;
    histories.set(exercise, {
      dates: keys.map((key) => key.slice(0, 10)),
      lastLoad: inUnit(top.weight ?? 0, top, unit),
      lastReps: top.reps ?? 5,
      easedSince: workingKey !== lastKey,
    });
  }
  return histories;
}

/** The athlete's usual spacing between sessions of a lift, in days. */
function usualSpacing(dates: readonly string[]): number {
  const gaps = dates
    .slice(1)
    .map((date, index) => dayDiff(dates.at(index) ?? date, date))
    .sort((a, b) => a - b);
  return gaps.at(Math.floor(gaps.length / 2)) ?? BREAK_DAYS;
}

/**
 * A lift the athlete has not trained for a while comes back below where they
 * left it, not where the plan kept climbing to in their absence: a squat last
 * done three weeks ago at 100 kg returns at ~97.5 kg rather than the 107.5 kg
 * the plan reached without them. Two weeks off costs nothing; each week beyond
 * costs 2.5%, to at most 10%, and progression resumes from there. Idempotent:
 * it only ever caps, so a second pass finds nothing left to lower.
 */
function applyReturnFromBreak(
  working: readonly WorkingDay[],
  input: AdaptationInput,
  exposures: LiftExposures,
  horizonEnd: string,
): void {
  for (const [exercise, history] of liftHistories(input.sets, exposures, input.weightUnit)) {
    if (history.dates.length < MIN_SESSIONS_FOR_BREAK) continue;
    const targets = working.filter(
      (day) => day.day.date <= horizonEnd && setsOf(day, exercise).length > 0,
    );
    const first = targets.at(0);
    const lastDate = history.dates.at(-1);
    if (!first || !lastDate) continue;
    const gap = dayDiff(lastDate, first.day.date);
    if (gap < Math.max(BREAK_DAYS, 2 * usualSpacing(history.dates))) continue;
    const weeksOff = Math.floor(gap / 7);
    const drop = Math.min(MAX_DETRAINING, DETRAINING_PER_WEEK * Math.max(0, weeksOff - 2));
    const label = exerciseLabel(exercise);
    const top = `${history.lastLoad} ${input.weightUnit} x ${history.lastReps}`;
    const left = history.easedSince
      ? `your last ${label}, and your last full session of it was ${top}`
      : `your last ${label} (${top})`;
    applyDecision(
      { log: { id: "break", date: lastDate }, exercise, sets: [] },
      {
        kind: "cap",
        load: history.lastLoad * (1 - drop),
        reps: history.lastReps,
        deload: false,
        reason: `it has been ${weeksOff} weeks since ${left}, so it eases back in below that and builds again`,
        followUp: `${label} keeps building from its return load`,
      },
      targets,
      { unit: input.weightUnit, fatigued: input.fatigued },
    );
  }
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

function paceClock(secondsPerKm: number, unit: string): string {
  const perUnit = unit === "miles" ? secondsPerKm * 1.609344 : secondsPerKm;
  const total = Math.round(perUnit);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}/${unit === "miles" ? "mi" : "km"}`;
}

interface RunUpdate {
  readonly from: number;
  readonly to: number;
  readonly reason: string;
}

/**
 * What lets a best ahead of the plan move the paces on this pass, or null when
 * nothing does.
 *
 * A best in the logs being adapted moves them at once. One already adapted can
 * still be ahead of the plan: the athlete was fatigued when it was logged, or
 * it was further than one step away. Only the pass that adapted the log used to
 * look at it, so such a best was lost for good — 5 km from 28:30 down to 25:00
 * left the plan at 34.8 of a proven 38.3, or at 32.8 when they were tired that
 * day. It counts until the plan has caught up, a step a week, as long as it was
 * run since the plan began: anything earlier was known when the plan's paces
 * were written.
 */
function paceEvidence(
  basis: RunEffort,
  input: AdaptationInput,
  newLogIds: ReadonlySet<string>,
  state: PlanEngineState,
): "new_best" | "standing_best" | null {
  if (input.logs.some((log) => newLogIds.has(log.id) && log.date === basis.date)) return "new_best";
  const { startDate } = input.plan;
  if (startDate == null || basis.date < startDate) return null;
  const movedOn = state.runVdotMovedOn;
  const waited = movedOn == null || dayDiff(movedOn, input.today) >= PACE_STEP_DAYS;
  return waited ? "standing_best" : null;
}

/** "October 3": a best can be weeks old by the time the plan catches up with it. */
function monthAndDay(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

/**
 * A best effort ahead of the plan moves its paces. The fitness comes from
 * buildRunPaceZones over the whole history, not from the one run, so a GPS
 * glitch or a mis-tagged ride is rejected the same way it is at generation.
 */
function decideRunUpdate(
  input: AdaptationInput,
  newLogIds: ReadonlySet<string>,
  state: PlanEngineState,
): { state: PlanEngineState; update: RunUpdate | null } {
  const efforts = collectRunEfforts(input.logs, input.sets, input.distanceUnit);
  const zones = buildRunPaceZones(efforts);
  if (state.runVdot == null) {
    // Nothing in the plan was written against a fitness yet: remember today's.
    return { state: { ...state, runVdot: zones?.vdot ?? null }, update: null };
  }
  if (!zones || input.fatigued || zones.vdot < state.runVdot + MIN_VDOT_GAIN) {
    return { state, update: null };
  }
  const evidence = paceEvidence(zones.basis, input, newLogIds, state);
  if (!evidence) return { state, update: null };
  const to =
    Math.round(Math.min(zones.vdot, state.runVdot * (1 + MAX_VDOT_GAIN_FRACTION)) * 10) / 10;
  const km = Math.round(zones.basis.meters / 100) / 10;
  const minutes = Math.floor(zones.basis.seconds / 60);
  const seconds = String(Math.round(zones.basis.seconds % 60)).padStart(2, "0");
  const ahead =
    evidence === "new_best"
      ? `on ${weekdayName(zones.basis.date)} is a new best`
      : `on ${monthAndDay(zones.basis.date)} is still ahead of the plan`;
  const thresholdFrom = paceClock(paceAtFraction(state.runVdot, 0.88), input.distanceUnit);
  const thresholdTo = paceClock(paceAtFraction(to, 0.88), input.distanceUnit);
  return {
    state: { ...state, runVdot: to, runVdotMovedOn: input.today },
    update: {
      from: state.runVdot,
      to,
      reason: `your ${km} km in ${minutes}:${seconds} ${ahead}, so run paces move up (threshold ${thresholdFrom} → ${thresholdTo})`,
    },
  };
}

function applyRunUpdate(days: readonly WorkingDay[], update: RunUpdate): void {
  const rescale = (text: string): string => rescalePaces(text, update.from, update.to).text;
  for (const day of days) {
    const mainWorkout = rescale(day.mainWorkout);
    const accessory = day.accessory ? rescale(day.accessory) : day.accessory;
    const notes = day.notes ? rescale(day.notes) : day.notes;
    const setNotes = day.day.sets.flatMap((set): [string, string][] => {
      const next = set.notes ? rescale(set.notes) : null;
      return next == null || next === set.notes ? [] : [[set.id, next]];
    });
    const changed =
      mainWorkout !== day.mainWorkout ||
      accessory !== day.accessory ||
      notes !== day.notes ||
      setNotes.length > 0;
    if (!changed) continue;
    day.mainWorkout = mainWorkout;
    day.accessory = accessory;
    day.notes = notes;
    for (const [setId, next] of setNotes) day.setNotes.set(setId, next);
    day.changes.push({
      exercise: "run_paces",
      kind: "pace",
      from: update.from,
      to: update.to,
      unit: "vdot",
    });
    day.reasons.push(update.reason);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function initialState(input: AdaptationInput): PlanEngineState {
  return (
    input.plan.engineState ?? { version: 1, runVdot: null, adaptedLogIds: [], updatedAt: input.now }
  );
}

/** Training logs not yet adapted, recent enough to matter, oldest first. */
function logsToAdapt(input: AdaptationInput, state: PlanEngineState): AdaptationLog[] {
  const seen = new Set(state.adaptedLogIds);
  const windowStart = addDaysToISODate(input.today, -ADAPTATION_WINDOW_DAYS);
  const planStart = input.plan.startDate ?? "";
  // Whichever is later: nothing from before the plan, nothing too old to matter.
  const earliest = planStart > windowStart ? planStart : windowStart;
  return input.logs
    .filter(
      (log) =>
        log.countsAsTraining !== false &&
        !seen.has(log.id) &&
        log.date >= earliest &&
        log.date <= input.today,
    )
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/** A lift's sessions before a date, newest first; several on one day in the order they were read. */
function sessionsBefore(
  sets: readonly AdaptationSet[],
  exercise: string,
  log: AdaptationLog,
): AdaptationSet[][] {
  const byLog = new Map<string, AdaptationSet[]>();
  for (const set of sets) {
    if (liftKey(set) !== exercise || set.workoutLogId === log.id) continue;
    if (set.date >= log.date || !isAdaptableSet(set)) continue;
    byLog.set(set.workoutLogId, [...(byLog.get(set.workoutLogId) ?? []), set]);
  }
  return [...byLog.values()].sort((a, b) => b[0].date.localeCompare(a[0].date));
}

/** Each weighted exercise the log trained, and what each is read against. */
function sessionsOf(
  log: AdaptationLog,
  sets: readonly AdaptationSet[],
  exposures: LiftExposures,
): ReadSession[] {
  const byExercise = new Map<string, AdaptationSet[]>();
  for (const set of sets) {
    const lift = loggedLift(set);
    if (lift == null || set.workoutLogId !== log.id || !isAdaptableSet(set)) continue;
    if (implementFor(set.exerciseName) === "bodyweight") continue;
    const list = byExercise.get(lift) ?? [];
    list.push(set);
    byExercise.set(lift, list);
  }
  return [...byExercise].map(([exercise, logged]) => {
    const ordered = [...logged].sort((a, b) => (a.setNumber ?? 0) - (b.setNumber ?? 0));
    return {
      session: { log, exercise, sets: ordered },
      previous: previousAtThisLoad(ordered, sessionsBefore(sets, exercise, log)) ?? null,
      exposure: exposures.find(exercise, log.id),
    };
  });
}

function buildInputs(day: WorkingDay, input: AdaptationInput, reason: string): CoachNoteInputs {
  const prior = day.day.aiInputsUsed;
  return {
    ...(day.phase ? { planPhase: day.phase } : {}),
    ...(prior?.replacedPrescription ? { replacedPrescription: prior.replacedPrescription } : {}),
    ...(prior?.lastFatigueReduction ? { lastFatigueReduction: prior.lastFatigueReduction } : {}),
    lastModification: { kind: "auto_progression", reason: reason.slice(0, 400), at: input.now },
    progressionChanges: day.changes.slice(0, 10).map((change) => ({ ...change })),
    // Only a hold made this pass: an earlier one is over once the engine
    // changes the day again (a later log, or the hold taken back).
    ...(day.missedSessionHold ? { missedSessionHold: day.missedSessionHold } : {}),
  };
}

/** What the pass changed on one prescribed set: its load, its notes, a long run's distance; null for none. */
function setUpdateFor(
  day: WorkingDay,
  set: AdaptablePlanSet,
  input: AdaptationInput,
): SetLoadUpdate | null {
  const weight = day.touchedSets.has(set.id) ? day.weights.get(set.id) : undefined;
  const notes = day.setNotes.get(set.id);
  const meters = day.touchedRuns.has(set.id) ? day.runMeters.get(set.id) : undefined;
  if (weight == null && notes == null && meters == null) return null;
  return {
    setId: set.id,
    ...(weight == null ? {} : { weight, weightUnit: input.weightUnit }),
    ...(notes == null ? {} : { notes }),
    ...(meters == null ? {} : storedRunDistance(set, meters, input.distanceUnit)),
  };
}

function toDayAdaptation(day: WorkingDay, input: AdaptationInput): DayAdaptation | null {
  if (day.changes.length === 0) return null;
  const setUpdates = day.day.sets.flatMap((set) => setUpdateFor(day, set, input) ?? []);
  const sentences = [...new Set(day.reasons)].map(
    (reason) => `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`,
  );
  const rationale = `Auto-progression: ${sentences.join(" ")}`.slice(0, RATIONALE_MAX);
  return {
    planDayId: day.day.id,
    setUpdates,
    ...(day.mainWorkout === day.day.mainWorkout ? {} : { mainWorkout: day.mainWorkout }),
    ...(day.accessory === (day.day.accessory ?? null) ? {} : { accessory: day.accessory }),
    ...(day.notes === (day.day.notes ?? null) ? {} : { notes: day.notes }),
    rationale,
    inputsUsed: buildInputs(day, input, rationale),
    changes: day.changes,
  };
}

export function adaptPlan(input: AdaptationInput): AdaptationResult {
  let state = initialState(input);
  const newLogs = logsToAdapt(input, state);
  const excluded = input.excludedDayIds ?? new Set<string>();
  const working = input.upcoming
    .filter((day) => !excluded.has(day.id) && day.date >= input.today)
    .map((day) => toWorkingDay(day, input));
  const horizonEnd = addDaysToISODate(input.today, LOAD_HORIZON_DAYS);
  const exposures = readExposures(input);
  const ctx: ApplyContext = {
    unit: input.weightUnit,
    fatigued: input.fatigued,
    isEased: (exercise, planDayId) => exposures.isEased(exercise, planDayId),
  };
  const missRecord = openMissRecord(working, input, state);

  for (const log of newLogs) {
    for (const read of sessionsOf(log, input.sets, exposures)) {
      const { session, exposure } = read;
      const decision = decide(read, input.weightUnit);
      // A light day that went badly says nothing about the heavy ones.
      const lightOnly = decision.kind === "cap" && exposure?.light === true;
      const targets = working.filter(
        (day) =>
          day.day.date > log.date &&
          day.day.date <= horizonEnd &&
          setsOf(day, session.exercise).length > 0 &&
          (!lightOnly || exposures.find(session.exercise, day.day.id)?.light === true),
      );
      if (targets.length === 0) continue;
      applyDecision(session, decision, targets, ctx);
    }
  }

  if (missRecord) {
    state = { ...state, ...holdMissedSessions(working, input, missRecord, horizonEnd) };
  }

  applyReturnFromBreak(working, input, exposures, horizonEnd);

  const newLogIds = new Set(newLogs.map((log) => log.id));
  const run = decideRunUpdate(input, newLogIds, state);
  state = run.state;
  if (run.update) applyRunUpdate(working, run.update);

  const adaptedLogIds = newLogs.map((log) => log.id);
  const nextState: PlanEngineState = {
    ...state,
    adaptedLogIds: [...state.adaptedLogIds, ...adaptedLogIds].slice(-MAX_ADAPTED_LOG_IDS),
    updatedAt: input.now,
  };
  return {
    days: working.flatMap((day) => toDayAdaptation(day, input) ?? []),
    engineState: nextState,
    adaptedLogIds,
  };
}
