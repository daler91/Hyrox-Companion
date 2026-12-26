/**
 * Which sessions of a lift can be compared with each other.
 *
 * A plan does not ask the same of a lift every time it trains it. The week's
 * second session of it is a light one (LIGHT_EXPOSURE_FRACTION, about RPE 6),
 * and a deload week takes every one down to ~90% of the load at RPE 6
 * (strength.ts). Both are easier on purpose, and the adaptation used to read
 * them as any other session: a light day that felt hard pulled the heavy days
 * down to its load (-14%), and a deload that felt as easy as prescribed raised
 * the whole plan.
 *
 * Reading a session for what it was meant to be is all this module does; what
 * follows from it is decided in ./adaptation.ts.
 */
import { dayDiff } from "@shared/dateUtils";
import { SAME_KIND_OF_LOAD } from "@shared/progression";
import { storedWeightToDisplay, type WeightUnit } from "@shared/unitConversion";

import { planDeloadWeeks } from "../planBlueprint";
import type { AdaptablePlanSet, AdaptationInput, AdaptationSet } from "./adaptationTypes";
import { equivalentLoad, inUnit, isAdaptableSet, loggedLift } from "./adaptationWorking";
import { implementFor, liftKey, loadIncrement } from "./loadMath";

/** One session of a lift: logged, missed, or still to come. */
export interface LiftExposure {
  /** The workout log's id, or the plan day's. */
  readonly id: string;
  readonly date: string;
  /** Its heaviest set in the athlete's unit: as prescribed, or as done when nothing was. */
  readonly load: number;
  readonly reps: number;
  /** The plan wrote its load, rather than the athlete choosing it on the day. */
  readonly prescribed: boolean;
  /** The plan week trains the lift clearly heavier on another day. */
  readonly light: boolean;
  /** One of the plan's deload weeks prescribed it. */
  readonly deload: boolean;
  /** For a deload: the load it eased off from, the last one of its kind before that week. */
  readonly step: { readonly load: number; readonly reps: number } | null;
}

type RawExposure = Pick<LiftExposure, "id" | "date" | "load" | "reps" | "prescribed"> & {
  readonly deloadWeek: boolean;
};

export class LiftExposures {
  /** Each lift's sessions, oldest first. */
  constructor(private readonly byLift: ReadonlyMap<string, readonly LiftExposure[]>) {}

  /** The session of the lift in this log or on this plan day. */
  find(exercise: string, id: string): LiftExposure | undefined {
    return this.byLift.get(exercise)?.find((exposure) => exposure.id === id);
  }

  /** The plan meant this session of the lift to be easier than its working ones. */
  isEased(exercise: string, id: string): boolean {
    const exposure = this.find(exercise, id);
    return exposure !== undefined && (exposure.light || exposure.deload);
  }
}

function heaviest(
  sets: readonly { readonly load: number; readonly reps: number }[],
): { load: number; reps: number } | null {
  let top: { load: number; reps: number } | null = null;
  for (const set of sets) if (!top || set.load > top.load) top = { load: set.load, reps: set.reps };
  return top;
}

/** A logged session as it was prescribed; as it was done when nothing was. */
function loggedLoad(
  sets: readonly AdaptationSet[],
  unit: WeightUnit,
): { load: number; reps: number; prescribed: boolean } | null {
  const planned = heaviest(
    sets.flatMap((set) =>
      set.plannedWeight != null && set.plannedWeight > 0 && set.plannedReps != null
        ? [{ load: inUnit(set.plannedWeight, set, unit), reps: set.plannedReps }]
        : [],
    ),
  );
  if (planned) return { ...planned, prescribed: true };
  const done = heaviest(
    sets.map((set) => ({ load: inUnit(set.weight ?? 0, set, unit), reps: set.reps ?? 0 })),
  );
  return done && { ...done, prescribed: false };
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key == null) continue;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** What one lift's sessions are read with. */
interface LiftReading {
  readonly weekOf: (date: string) => number;
  /** One plate: the least a session can climb by. */
  readonly increment: number;
}

/**
 * Whether another session in the same week trains the lift clearly heavier.
 * One that came first and is a plate below the next is a plan climbing from
 * session to session, not a light day. A prescription is only light beside
 * another prescription: a heavier session the athlete put in themselves does
 * not change what this one was meant to be.
 */
function isLight(
  exposure: RawExposure,
  sessions: readonly RawExposure[],
  { weekOf, increment }: LiftReading,
): boolean {
  const week = weekOf(exposure.date);
  return sessions.some((other) => {
    if (weekOf(other.date) !== week) return false;
    if (!other.prescribed && exposure.prescribed) return false;
    const heavier = equivalentLoad(other.load, other.reps, exposure.reps);
    if (exposure.load >= heavier * SAME_KIND_OF_LOAD) return false;
    return other.date < exposure.date || exposure.load + increment < heavier;
  });
}

/**
 * Whether a session in one of the generator's deload weeks did ease off: a
 * plan of the athlete's own (a CSV) may climb straight through it. No heavier
 * than the last one of its kind is easing off, since a deload can keep the
 * load and halve the sets; with none before it, clearly lighter than the next.
 */
function easesOff(
  exposure: RawExposure,
  before: LiftExposure | undefined,
  after: RawExposure | undefined,
): boolean {
  if (before) return exposure.load <= equivalentLoad(before.load, before.reps, exposure.reps);
  if (!after) return true;
  return exposure.load < equivalentLoad(after.load, after.reps, exposure.reps) * SAME_KIND_OF_LOAD;
}

interface WeekSession {
  readonly session: RawExposure;
  readonly light: boolean;
}

/**
 * Whether a session that is the only one of its week is the light one: the
 * heavy day was moved to another week, or taken off the plan. The next week
 * that trains the lift says so, when it has both: the lone session is light
 * when it is nearer that week's light day than its heavy one.
 */
function isLoneLight(
  { session, light }: WeekSession,
  ordered: readonly WeekSession[],
  { weekOf }: LiftReading,
): boolean {
  if (light || !session.prescribed || session.deloadWeek) return light;
  const week = weekOf(session.date);
  const planned = ordered.filter((other) => other.session.prescribed);
  if (planned.some((other) => other.session !== session && weekOf(other.session.date) === week)) {
    return false;
  }
  const next = planned.find(
    (other) => weekOf(other.session.date) > week && !other.session.deloadWeek,
  );
  if (!next) return false;
  const loads = (kind: "light" | "heavy"): number[] =>
    planned
      .filter((other) => weekOf(other.session.date) === weekOf(next.session.date))
      .filter((other) => other.light === (kind === "light"))
      .map((other) => equivalentLoad(other.session.load, other.session.reps, session.reps));
  const lights = loads("light");
  if (lights.length === 0) return false;
  return session.load < (Math.max(...lights) + Math.max(...loads("heavy"))) / 2;
}

/** One lift's sessions, each read against its own week and the ones around it. */
function classify(sessions: readonly RawExposure[], reading: LiftReading): LiftExposure[] {
  const inWeek = sessions
    .map((session): WeekSession => ({ session, light: isLight(session, sessions, reading) }))
    .sort((a, b) => a.session.date.localeCompare(b.session.date));
  const ordered = inWeek.map((entry): WeekSession => ({
    ...entry,
    light: isLoneLight(entry, inWeek, reading),
  }));
  const read: LiftExposure[] = [];
  for (const [index, { session, light }] of ordered.entries()) {
    const { deloadWeek, ...exposure } = session;
    const before = read.findLast(
      (earlier) => earlier.prescribed && !earlier.deload && earlier.light === light,
    );
    const after = ordered
      .slice(index + 1)
      .find(
        (later) => later.session.prescribed && !later.session.deloadWeek && later.light === light,
      );
    const deload = deloadWeek && exposure.prescribed && easesOff(session, before, after?.session);
    read.push({
      ...exposure,
      light,
      deload,
      step: deload && before ? { load: before.load, reps: before.reps } : null,
    });
  }
  return read;
}

/** Every session of every weighted lift the pass can see, read for what it was meant to be. */
export function readExposures(input: AdaptationInput): LiftExposures {
  const unit = input.weightUnit;
  const deloadWeeks = new Set(planDeloadWeeks(input.plan.totalWeeks));
  const origin = input.plan.startDate ?? input.today;
  const weekOf = (date: string): number => Math.floor(dayDiff(origin, date) / 7) + 1;
  const byLift = new Map<string, RawExposure[]>();
  const add = (exercise: string, exposure: RawExposure): void => {
    byLift.set(exercise, [...(byLift.get(exercise) ?? []), exposure]);
  };

  const logged = input.sets.filter(
    (set) => isAdaptableSet(set) && implementFor(set.exerciseName) !== "bodyweight",
  );
  for (const [exercise, sets] of groupBy(logged, loggedLift)) {
    for (const [id, session] of groupBy(sets, (set) => set.workoutLogId ?? null)) {
      const top = loggedLoad(session, unit);
      if (!top) continue;
      const { date } = session[0];
      add(exercise, { id, date, ...top, deloadWeek: deloadWeeks.has(weekOf(date)) });
    }
  }

  const planned = (set: AdaptablePlanSet): { load: number; reps: number } => ({
    load: storedWeightToDisplay(
      set.weight ?? 0,
      { weightUnit: set.weightUnit },
      { weightUnit: unit },
    ),
    reps: set.reps ?? 5,
  });
  const planDays = [
    ...(input.missed ?? []).map((day) => ({ ...day, id: day.planDayId })),
    ...input.upcoming,
  ];
  for (const day of planDays) {
    const weighted = day.sets.filter((set) => set.weight != null && set.weight > 0);
    for (const [exercise, sets] of groupBy(weighted, liftKey)) {
      const top = heaviest(sets.map(planned));
      if (!top) continue;
      add(exercise, {
        id: day.id,
        date: day.date,
        ...top,
        prescribed: true,
        deloadWeek: deloadWeeks.has(day.weekNumber),
      });
    }
  }

  return new LiftExposures(
    new Map(
      [...byLift].map(([exercise, sessions]) => [
        exercise,
        classify(sessions, { weekOf, increment: loadIncrement(exercise, unit) }),
      ]),
    ),
  );
}
