import type { WorkoutLog } from "@shared/schema";

import { getLocalHour, usableTimezone } from "../timezone";

/** What combining reads off each source log. */
export type CombinedSource = Pick<
  WorkoutLog,
  | "source"
  | "focus"
  | "accessory"
  | "duration"
  | "calories"
  | "rpe"
  | "distanceMeters"
  | "elevationGain"
  | "avgHeartrate"
  | "maxHeartrate"
  | "avgSpeed"
  | "maxSpeed"
  | "avgCadence"
  | "avgWatts"
  | "sufferScore"
  | "startedAt"
  | "timeOfDayMin"
  | "countsAsTraining"
>;

/** The columns combining works out; one the sources can't answer is left out. */
export type CombinedMetrics = Partial<Omit<CombinedSource, "source" | "focus">>;

type Reading<T> = (log: CombinedSource) => T | null | undefined;

const RUN_FOCUS = /run/i;

/** A log the athlete wrote, as opposed to one a device sync created. */
export function isAthletesOwnLog(log: Pick<WorkoutLog, "source">): boolean {
  return log.source == null || log.source === "manual";
}

function known<T>(logs: readonly CombinedSource[], read: Reading<T>): T[] {
  return logs.map(read).filter((value): value is T & {} => value != null);
}

function total<T extends number>(logs: readonly CombinedSource[], read: Reading<T>) {
  const values = known(logs, read);
  return values.length > 0
    ? (values.reduce<number>((sum, value) => sum + value, 0) as T)
    : undefined;
}

/**
 * The average of the parts that have one, each weighed by its time, and the
 * share of the workout those parts cover.
 */
function averageOver(logs: readonly CombinedSource[], read: Reading<number>) {
  const timed = logs.every((log) => (log.duration ?? 0) > 0);
  let whole = 0;
  let covered = 0;
  let weighed = 0;
  for (const log of logs) {
    const weight = timed ? (log.duration ?? 0) : 1;
    const value = read(log);
    whole += weight;
    if (value == null) continue;
    covered += weight;
    weighed += value * weight;
  }
  return {
    value: covered > 0 ? Math.round(weighed / covered) : undefined,
    share: whole > 0 ? covered / whole : 0,
  };
}

/**
 * Heart rate over the parts, left out when it was measured for less than half
 * of the workout: a ten-minute warm-up's says nothing about the hour after it.
 */
function averageHeartrate(parts: readonly CombinedSource[]): number | undefined {
  const { value, share } = averageOver(parts, (log) => log.avgHeartrate);
  return share >= 0.5 ? value : undefined;
}

/** The highest known maximum, unless it is below the average beside it. */
function maxHeartrateBeside(average: number | undefined, maxima: readonly number[]) {
  const highest = Math.max(...maxima);
  return maxima.length > 0 && highest >= (average ?? 0) ? highest : undefined;
}

function startHour(log: CombinedSource, timezone: string | null | undefined): number {
  if (log.startedAt) return getLocalHour(log.startedAt, usableTimezone(timezone));
  return log.timeOfDayMin == null ? Infinity : log.timeOfDayMin / 60;
}

/**
 * Parts of one workout (a warm-up jog, then the lift): what they add up to.
 *
 * Distance adds up only when every part has one and they are all runs, or none
 * is. A run's pace is read from a log's distance over its time, so a 5 km run
 * combined with 45 minutes of lifting would come out as a 14 min/km run; the
 * run's own set still carries its distance. Speed, cadence and power describe
 * one part only and are left out.
 */
function metricsOfParts(
  parts: readonly CombinedSource[],
  timezone: string | null | undefined,
): CombinedMetrics {
  const avgHeartrate = averageHeartrate(parts);
  const runs = parts.filter((log) => RUN_FOCUS.test(log.focus)).length;
  const distances = known(parts, (log) => log.distanceMeters);
  const oneSport = runs === 0 || runs === parts.length;
  const opening = parts.reduce((earliest, log) =>
    startHour(log, timezone) < startHour(earliest, timezone) ? log : earliest,
  );
  return {
    accessory: known(parts, (log) => log.accessory?.trim() || null).join("\n---\n") || undefined,
    duration: total(parts, (log) => log.duration),
    calories: total(parts, (log) => log.calories),
    rpe: averageOver(parts, (log) => log.rpe).value,
    distanceMeters:
      oneSport && distances.length === parts.length
        ? total(parts, (log) => log.distanceMeters)
        : undefined,
    elevationGain: total(parts, (log) => log.elevationGain),
    avgHeartrate,
    maxHeartrate: maxHeartrateBeside(
      avgHeartrate,
      known(parts, (log) => log.maxHeartrate),
    ),
    sufferScore: total(parts, (log) => log.sufferScore),
    startedAt: opening.startedAt ?? undefined,
    timeOfDayMin: opening.timeOfDayMin ?? undefined,
  };
}

/**
 * One session recorded twice: each figure once. As when a recording is linked
 * to a log, what the athlete entered stands and the recording fills the gaps,
 * so [records] come with the athlete's own log first (athletesOwnFirst).
 */
function metricsOfOneSession(records: readonly CombinedSource[]): CombinedMetrics {
  const first = <T>(read: Reading<T>): T | undefined => known(records, read)[0];
  const avgHeartrate = first((log) => log.avgHeartrate);
  return {
    accessory: first((log) => log.accessory?.trim() || null),
    duration: first((log) => log.duration),
    calories: first((log) => log.calories),
    rpe: first((log) => log.rpe),
    distanceMeters: first((log) => log.distanceMeters),
    elevationGain: first((log) => log.elevationGain),
    avgHeartrate,
    maxHeartrate: maxHeartrateBeside(
      avgHeartrate,
      known(records, (log) => log.maxHeartrate),
    ),
    avgSpeed: first((log) => log.avgSpeed),
    maxSpeed: first((log) => log.maxSpeed),
    avgCadence: first((log) => log.avgCadence),
    avgWatts: first((log) => log.avgWatts),
    sufferScore: first((log) => log.sufferScore),
    startedAt: first((log) => log.startedAt),
    timeOfDayMin: first((log) => log.timeOfDayMin),
  };
}

/** The athlete's own logs before the imported ones, otherwise in the order given. */
export function athletesOwnFirst<T extends Pick<WorkoutLog, "source">>(logs: readonly T[]): T[] {
  return [
    ...logs.filter((log) => isAthletesOwnLog(log)),
    ...logs.filter((log) => !isAthletesOwnLog(log)),
  ];
}

/** The metrics of the workout [sources] are combined into. */
export function combinedMetrics(
  sources: readonly CombinedSource[],
  options: { readonly sameSession: boolean; readonly timezone?: string | null },
): CombinedMetrics {
  const metrics = options.sameSession
    ? metricsOfOneSession(athletesOwnFirst(sources))
    : metricsOfParts(sources, options.timezone);
  // Training unless none of it was (a walk and a yoga session).
  const training = sources.some((log) => log.countsAsTraining !== false);
  return training ? metrics : { ...metrics, countsAsTraining: false };
}
