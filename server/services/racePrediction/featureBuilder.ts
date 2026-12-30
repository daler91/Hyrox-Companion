/**
 * Deterministic feature builder for the Race Predictor.
 *
 * Turns the athlete's logged exercise history into structured per-segment
 * features (best/median split, sample size, recency, logged load vs the
 * division-standard load) plus a deterministic baseline finish estimate. The
 * features are the input to the AI estimation layer, and the baseline is the
 * fallback whenever AI is unavailable — so this module is pure (no AI, no DB)
 * and fully unit-tested.
 *
 * Unit handling (see the 🛡️ sentinel in shared/unitConversion.ts):
 *  - `time` is stored in MINUTES → multiply by 60 for seconds.
 *  - A logged set may be a *partial* effort (e.g. a 500 m SkiErg interval, not
 *    the full 1000 m race station), so each set's time is projected to the full
 *    race-station amount with a power law (T2 = T1·(D2/D1)^EXP) over the logged
 *    distance/reps vs the station target. The exponent is station-specific
 *    (see STATION_PROJECTION_EXPONENT): endurance/erg/ballistic-rep work uses
 *    Riegel's 1.06, while load-and-grind stations use a steeper exponent because
 *    they fatigue faster than running pace. We only trust efforts within 0.5×–2×
 *    of the full amount; further-out efforts are too unreliable to extrapolate
 *    and are dropped (the station then falls back to its benchmark). A set with
 *    no logged distance/reps is assumed to be a full effort.
 *  - logged distances are in the unit each row was written in. Rows stamped
 *    since audit L4 record it in `distance_unit` ("m"/"ft") and are read under
 *    that stamp (`storedDistanceToMetersStamped` — read-only, so the
 *    read-convert-write drift caveat does not apply), so a later preference
 *    switch converts instead of reinterpreting. KNOWN LIMITATION (accepted):
 *    LEGACY rows carry no stamp and are read under the athlete's *current*
 *    stored unit (m for km users, ft for miles users) — right unless the
 *    athlete switched preference, and unrecoverable when they did. A mis-read
 *    legacy effort usually falls outside the trust band and degrades to the
 *    station benchmark — a graceful, sane fallback, and the same legacy-row
 *    trade-off the rest of the app accepts.
 *  - logged weights follow the same stamp rule: a stamped row is converted into
 *    the athlete's current unit (`storedWeightToDisplay`), a legacy row is
 *    assumed to already be in it. The canonical-kg division standard is
 *    converted INTO that same unit (`kgToUserWeight`, the sanctioned direction)
 *    and compared there.
 */
import { clamp, medianOrNull } from "@shared/numeric";
import {
  type Division,
  type Gender,
  HYROX_STATION_ORDER,
  type HyroxStation,
  RACE_SEGMENTS,
  type RaceSegmentKind,
  resolveRaceReference,
  RUN_EXERCISE_NAME,
  RUN_LEG_DISTANCE_METERS,
  type StoredGender,
  TOTAL_STATIONS,
} from "@shared/raceSpec";
import { type ExerciseName, normalizeExerciseName } from "@shared/schema";
import {
  kgToUserWeight,
  storedDistanceToMetersStamped,
  storedWeightToDisplay,
} from "@shared/unitConversion";

import type { LoggedExerciseSetWithDate } from "../../storage/shared";
import { raceLegsFromRuns } from "./otherRuns";

export interface SegmentFeature {
  exerciseName: ExerciseName;
  kind: RaceSegmentKind;
  /** Fastest single logged split in seconds, or null when never logged. Like the
   *  median, it is for the full station (or 1 km) at the division's load: each
   *  set is scaled by its own distance or reps, and by its own weight. A run
   *  that is not a timed 1 km is scaled by its kind too (runsInferred). */
  bestSeconds: number | null;
  /** Median split across independent sessions (each session contributes its own
   *  median), or null when never logged. */
  medianSeconds: number | null;
  /** Count of independent training sessions (workout logs) with a usable time —
   *  repeated sets in one session count once. */
  sampleSize: number;
  /** Whole days since the most recent logged set, or null when never logged. */
  lastTrainedDaysAgo: number | null;
  /** Heaviest load among the timed sets, in the athlete's weight unit, or null.
   *  How race-like the training was; the splits above already allow for it. */
  loggedLoadUserUnit: number | null;
  /** Division-standard load converted to the athlete's weight unit, or null. */
  standardLoadUserUnit: number | null;
  /** loggedLoad / standardLoad (same unit), or null when either is unknown. */
  loadRatio: number | null;
}

export interface BaselineSegmentEstimate {
  index: number;
  kind: RaceSegmentKind;
  exerciseName: ExerciseName;
  label: string;
  estimatedSeconds: number;
  basis: "logged" | "benchmark";
  sampleSize: number;
  /** Cohort reference split (station p50 / run-leg curve value), independent of
   *  the athlete's logged data — used as the anchor for the AI clamp. */
  benchmarkSeconds: number;
  /** Fastest physically-plausible split for this segment (≈ world-class). */
  floorSeconds: number;
}

export interface RacePredictionFeatures {
  division: Division;
  resolvedGender: Gender | null;
  genderAssumed: boolean;
  /** Canonical age band actually used, or null when an all-ages cohort was used. */
  resolvedAgeGroup: string | null;
  /** True when the athlete's specific age group was not applied (unknown or too thin). */
  ageGroupAssumed: boolean;
  weightUnit: string;
  runFeature: SegmentFeature;
  /** True when the run splits come from the pace of the athlete's other runs
   *  (otherRuns.ts), because they have no timed 1 km ones. */
  runsInferred: boolean;
  stationFeatures: Record<HyroxStation, SegmentFeature>;
  baselineSegments: BaselineSegmentEstimate[];
  /** Modeled total transition (roxzone) time included in the finish, in seconds. */
  transitionSeconds: number;
  deterministicFinishSeconds: number;
  dataCompleteness: { stationsWithData: number; totalStations: number; hasRunData: boolean };
}

export interface AthleteProfileInput {
  division: string | null | undefined;
  gender: StoredGender;
  weightUnit: string | null | undefined;
  distanceUnit?: string | null;
  /** Raw or canonical age-group label; resolved/normalized downstream. */
  ageGroup?: string | null;
}

function daysSince(dateStr: string, now: Date): number | null {
  const then = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(then)) return null;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.max(0, Math.round((today - then) / 86_400_000));
}

// --- Race-realism model -----------------------------------------------------
// Logged efforts are FRESH gym efforts, but race splits are run under
// cumulative fatigue. So we (a) discount fresh efforts toward race pace, and
// (b) anchor every split on the real cohort median, letting the athlete's
// logged data move it only within a bounded band. This keeps the breakdown
// realistic and internally consistent — a fast gym time can't surface as a
// world-class race split next to field-median benchmark segments.
const RUN_FATIGUE_FACTOR = 1.15; // a fresh 1 km maps to a ~15% slower race run
const STATION_FATIGUE_FACTOR = 1.1; // a fresh station effort maps to ~10% slower
/** A personalized split stays within [MIN, MAX] × the cohort median: at most
 *  20% faster than the field median, up to 50% slower. */
export const MIN_PERSONAL_FRACTION = 0.8;
export const MAX_PERSONAL_FRACTION = 1.5;

/**
 * Adjust a logged station split for the gap between the load it was done at
 * and the division-standard load. Conservative and clamped: trained
 * lighter than standard → predicted a little slower; trained heavier → a little
 * faster. Returns the input unchanged when the ratio is unknown.
 */
function loadAdjust(seconds: number, loadRatio: number | null): number {
  if (loadRatio == null || !Number.isFinite(loadRatio) || loadRatio <= 0) return seconds;
  const K = 0.25;
  const factor = clamp(1 + K * (1 - loadRatio), 0.85, 1.25);
  return seconds * factor;
}

/** `load / standard`, or null when either is unknown or there is no standard to compare with. */
function ratioOrNull(load: number | null, standard: number | null): number | null {
  return load != null && standard != null && standard > 0 ? load / standard : null;
}

/** The full race-station amount a logged set is normalized up/down to. */
interface SegmentTarget {
  distanceMeters?: number;
  reps?: number;
}

/** The athlete's current preferred units: the unit loads are compared in, and
 *  the fallback for interpreting legacy (unstamped) rows. */
interface AthleteUnits {
  weightUnit: string;
  distanceUnit: string;
}

// Projection power law (T2 = T1·(D2/D1)^EXP) extrapolates a partial effort to
// the full race amount slightly worse than linear, matching how pace/output
// fades over distance/reps. Riegel's widely-used 1.06 fits true endurance, erg,
// and ballistic-rep work (run/row/ski/wall balls). The load-and-grind stations
// (sleds, carry, lunges, burpees) fatigue on grip/load/mechanics far faster than
// running pace, so a single endurance exponent overstates their capacity at the
// full amount; they get a steeper exponent. Tunable heuristics, not measured.
const ENDURANCE_PROJECTION_EXPONENT = 1.06;
const LOAD_GRIND_PROJECTION_EXPONENT = 1.1;

const STATION_PROJECTION_EXPONENT: Record<HyroxStation, number> = {
  skierg: ENDURANCE_PROJECTION_EXPONENT,
  rowing: ENDURANCE_PROJECTION_EXPONENT,
  wall_balls: ENDURANCE_PROJECTION_EXPONENT,
  sled_push: LOAD_GRIND_PROJECTION_EXPONENT,
  sled_pull: LOAD_GRIND_PROJECTION_EXPONENT,
  farmers_carry: LOAD_GRIND_PROJECTION_EXPONENT,
  sandbag_lunges: LOAD_GRIND_PROJECTION_EXPONENT,
  burpee_broad_jump: LOAD_GRIND_PROJECTION_EXPONENT,
};

/** Projection exponent for a segment. Stations look up their own exponent; the
 *  run leg (and any non-station) uses the endurance default. */
function projectionExponentFor(kind: RaceSegmentKind, exerciseName: ExerciseName): number {
  return kind === "station"
    ? (STATION_PROJECTION_EXPONENT[exerciseName as HyroxStation] ?? ENDURANCE_PROJECTION_EXPONENT)
    : ENDURANCE_PROJECTION_EXPONENT;
}

// Only trust an effort for projection when it covers between this fraction and
// this multiple of the full race amount; further out, extrapolation is too
// unreliable, so the set is dropped and the station falls back to its benchmark.
const MIN_TRUST_RATIO = 0.5;
const MAX_TRUST_RATIO = 2;

/** Power-law factor (target → logged) at `exponent`, or null when logged is
 *  outside the trust band. */
function trustedFactor(target: number, logged: number, exponent: number): number | null {
  const ratio = logged / target;
  if (ratio < MIN_TRUST_RATIO || ratio > MAX_TRUST_RATIO) return null;
  return Math.pow(target / logged, exponent);
}

/** A logged measure (distance or reps) usable for projection, or null otherwise. */
function usableMeasure(value: number | null): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Factor that scales a logged partial effort's time to the full race-station
 * amount, or null when the effort is too far from the full amount to extrapolate
 * (the caller drops the set). Distance-based stations use the logged distance,
 * converted to meters under the row's own unit stamp (`distanceUnit` — the
 * athlete's current preference — only decides legacy, unstamped rows); rep-based
 * stations use logged reps. A set with no usable distance/rep count is assumed
 * full (1).
 */
function projectionFactor(
  set: LoggedExerciseSetWithDate,
  target: SegmentTarget,
  distanceUnit: string,
  exponent: number,
): number | null {
  if (target.distanceMeters != null) {
    const distance = usableMeasure(set.distance);
    if (distance == null) return 1;
    return trustedFactor(
      target.distanceMeters,
      storedDistanceToMetersStamped(distance, set, { distanceUnit }),
      exponent,
    );
  }
  if (target.reps != null) {
    const reps = usableMeasure(set.reps);
    if (reps == null) return 1;
    return trustedFactor(target.reps, reps, exponent);
  }
  return 1;
}

interface SegmentSetMetrics {
  /** One representative (median) projected split per training session. */
  sessionTimesSeconds: number[];
  /** Fastest single projected split across all sessions, or null. */
  bestSeconds: number | null;
  /** Heaviest load among the sets that produced a split, or null. */
  maxLoad: number | null;
  mostRecent: string | null;
}

/** Append a value to the array bucketed under `key`, creating the bucket as needed. */
function pushToBucket<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(value);
  else map.set(key, [value]);
}

/**
 * Projected full-station split time (seconds) for one logged set, or null when the
 * set carries no usable time, or its effort is too far from the full station to
 * trust (the caller drops it). Bundles the time-validity guard with the projection
 * so the accumulation loop stays flat.
 *
 * `load` is the set's own weight, and scales its own time only. The heaviest
 * weight of the history used to scale the median of all of it: one 200 kg push
 * in 280 s beside four 100 kg ones in 170 s left the median at 170 s and took
 * the 200 kg discount off it, so a slower, heavier session predicted a finish
 * 31 s faster.
 */
function projectedSplitSeconds(
  set: LoggedExerciseSetWithDate,
  target: SegmentTarget,
  distanceUnit: string,
  exponent: number,
  load: { readonly weight: number | null; readonly standard: number | null },
): number | null {
  // `usableMeasure`, not a null/finite check: the set schema permits `time: 0`
  // (`z.number().min(0)`), and a zero-time set used to project to a 0-second
  // station split that entered the session median and became `bestSeconds` —
  // an unbeatable fastest split from a set the athlete never timed (audit H12).
  // The same guard drops a negative, which is equally not a time.
  const timeMinutes = usableMeasure(set.time);
  if (timeMinutes == null) return null;
  const factor = projectionFactor(set, target, distanceUnit, exponent);
  // null → effort too far from the full station to trust; drop this split.
  if (factor == null) return null;
  return loadAdjust(timeMinutes * 60 * factor, ratioOrNull(load.weight, load.standard));
}

/**
 * The set's weight in the athlete's current unit, or null when it has none.
 * Stamp-aware: rows logged under different weight units compare in ONE unit, so
 * a kg-era 100 isn't outbid by a lbs-era 180 (≈ 81.6 kg). Legacy rows pass
 * through unchanged.
 */
function weightInUserUnit(set: LoggedExerciseSetWithDate, units: AthleteUnits): number | null {
  return set.weight != null && Number.isFinite(set.weight)
    ? storedWeightToDisplay(set.weight, set, units)
    : null;
}

function accumulateSetMetrics(
  sets: Iterable<LoggedExerciseSetWithDate>,
  units: AthleteUnits,
  /** The set's split for the full segment, or null when it says nothing about one. */
  splitOf: (set: LoggedExerciseSetWithDate, weight: number | null) => number | null,
): SegmentSetMetrics {
  // Group projected split times by session (workoutLogId) so repeated intervals
  // logged in one workout count as a single, de-correlated sample instead of
  // inflating confidence and dragging the median toward same-session fatigued
  // efforts. Each session contributes its median split; sampleSize downstream is
  // the number of independent sessions, not the raw set count.
  const sessionSplits = new Map<string, number[]>();
  let maxLoad: number | null = null;
  let mostRecent: string | null = null;
  let bestSeconds: number | null = null;

  for (const set of sets) {
    const weight = weightInUserUnit(set, units);
    const seconds = splitOf(set, weight);
    if (seconds != null) {
      pushToBucket(sessionSplits, set.workoutLogId, seconds);
      if (bestSeconds == null || seconds < bestSeconds) bestSeconds = seconds;
      // Read only from the sets whose time counted: the load says how the splits
      // were done, and an untimed 15 m push at 220 kg is not one of them.
      // M-NEW-5 (MATHEMATICAL_AUDIT_2026-10-18)
      if (weight != null && (maxLoad == null || weight > maxLoad)) maxLoad = weight;
    }
    if (set.date && (mostRecent === null || set.date > mostRecent)) {
      mostRecent = set.date;
    }
  }

  // medianOrNull() is non-null here because every bucket has at least one split.
  const sessionTimesSeconds = Array.from(sessionSplits.values(), (splits) => medianOrNull(splits)!);
  return { sessionTimesSeconds, bestSeconds, maxLoad, mostRecent };
}

function buildSegmentFeature(
  exerciseName: ExerciseName,
  kind: RaceSegmentKind,
  sets: LoggedExerciseSetWithDate[],
  standardLoadKg: number | undefined,
  target: SegmentTarget,
  units: AthleteUnits,
  now: Date,
): SegmentFeature {
  const standardLoadUserUnit =
    standardLoadKg == null ? null : kgToUserWeight(standardLoadKg, units.weightUnit);
  const exponent = projectionExponentFor(kind, exerciseName);
  const metrics = accumulateSetMetrics(sets, units, (set, weight) =>
    projectedSplitSeconds(set, target, units.distanceUnit, exponent, {
      weight,
      standard: standardLoadUserUnit,
    }),
  );

  return {
    exerciseName,
    kind,
    ...splitSummary(metrics, now),
    loggedLoadUserUnit: metrics.maxLoad,
    standardLoadUserUnit,
    loadRatio: ratioOrNull(metrics.maxLoad, standardLoadUserUnit),
  };
}

function splitSummary(
  { sessionTimesSeconds, bestSeconds, mostRecent }: SegmentSetMetrics,
  now: Date,
): Pick<SegmentFeature, "bestSeconds" | "medianSeconds" | "sampleSize" | "lastTrainedDaysAgo"> {
  return {
    bestSeconds,
    medianSeconds: medianOrNull(sessionTimesSeconds),
    sampleSize: sessionTimesSeconds.length,
    lastTrainedDaysAgo: mostRecent ? daysSince(mostRecent, now) : null,
  };
}

/**
 * The run feature from the athlete's other runs, for when none was a timed 1 km.
 * otherRuns.ts reads each as a race leg; the splits here are fresh 1 km ones,
 * which the baseline slows down again.
 */
function buildOtherRunsFeature(
  setsByExercise: ReadonlyMap<ExerciseName, readonly LoggedExerciseSetWithDate[]>,
  units: AthleteUnits,
  now: Date,
): SegmentFeature {
  const legs = raceLegsFromRuns(setsByExercise, units.distanceUnit, now);
  const metrics = accumulateSetMetrics(legs.keys(), units, (set) => {
    const leg = legs.get(set);
    return leg == null ? null : leg / RUN_FATIGUE_FACTOR;
  });
  return {
    exerciseName: RUN_EXERCISE_NAME,
    kind: "run",
    ...splitSummary(metrics, now),
    loggedLoadUserUnit: null,
    standardLoadUserUnit: null,
    loadRatio: null,
  };
}

/**
 * Build per-segment features and a deterministic baseline finish estimate from
 * the athlete's logged sets + competition profile.
 */
export function buildRacePredictionFeatures(
  sets: LoggedExerciseSetWithDate[],
  profile: AthleteProfileInput,
  now: Date = new Date(),
): RacePredictionFeatures {
  const weightUnit = profile.weightUnit || "kg";
  const distanceUnit = profile.distanceUnit || "km";
  const units: AthleteUnits = { weightUnit, distanceUnit };
  const { division, resolvedGender, genderAssumed, resolvedAgeGroup, ageGroupAssumed, reference } =
    resolveRaceReference(profile.division, profile.gender, profile.ageGroup);

  // Bucket logged sets by canonical exercise key.
  const byExercise = new Map<ExerciseName, LoggedExerciseSetWithDate[]>();
  for (const set of sets) {
    const canonical = normalizeExerciseName(set.exerciseName);
    if (!canonical) continue;
    pushToBucket(byExercise, canonical, set);
  }

  const timedRuns = buildSegmentFeature(
    RUN_EXERCISE_NAME,
    "run",
    byExercise.get(RUN_EXERCISE_NAME) ?? [],
    undefined,
    { distanceMeters: RUN_LEG_DISTANCE_METERS },
    units,
    now,
  );

  // A timed 1 km is the race's own distance, so any beats the other runs.
  const otherRuns = timedRuns.sampleSize > 0 ? null : buildOtherRunsFeature(byExercise, units, now);
  const runFeature = otherRuns ?? timedRuns;
  const runsInferred = otherRuns != null && otherRuns.sampleSize > 0;

  const stationFeatures = {} as Record<HyroxStation, SegmentFeature>;
  for (const station of HYROX_STATION_ORDER) {
    const standard = reference.stations[station];
    stationFeatures[station] = buildSegmentFeature(
      station,
      "station",
      byExercise.get(station) ?? [],
      standard.loadKg,
      { distanceMeters: standard.distanceMeters, reps: standard.reps },
      units,
      now,
    );
  }

  // Deterministic baseline: logged median where available (each split already at
  // the station's race load), benchmark fallback otherwise. Summed across all 16 segments.
  const baselineSegments: BaselineSegmentEstimate[] = RACE_SEGMENTS.map((segment) => {
    if (segment.kind === "run") {
      const floorSeconds = reference.runKmFloorSeconds;
      // Run legs follow the cohort's real fatigue curve (run_1..run_8 get slower).
      const position = (segment.index - 1) / 2; // 1,3,…,15 → 0..7
      const curve = reference.runLegBenchmarkSeconds;
      if (runFeature.medianSeconds != null) {
        // Convert the athlete's FRESH 1 km median to a race-pace average, then
        // express it as a BOUNDED scale vs the cohort's average run and apply it
        // to the fatigue curve. Bounding keeps run splits anchored to real race
        // pacing (a fresh 4:30 can't become a 3:44 race run) while preserving
        // the athlete's relative speed and the curve's degradation shape.
        const curveMean = curve.reduce((t, v) => t + v, 0) / curve.length;
        const raceEquivMean = runFeature.medianSeconds * RUN_FATIGUE_FACTOR;
        const scale =
          curveMean > 0
            ? clamp(raceEquivMean / curveMean, MIN_PERSONAL_FRACTION, MAX_PERSONAL_FRACTION)
            : 1;
        return {
          ...segment,
          estimatedSeconds: Math.max(Math.round(curve[position] * scale), floorSeconds),
          basis: "logged" as const,
          sampleSize: runFeature.sampleSize,
          benchmarkSeconds: curve[position],
          floorSeconds,
        };
      }
      return {
        ...segment,
        estimatedSeconds: Math.max(Math.round(curve[position]), floorSeconds),
        basis: "benchmark" as const,
        sampleSize: 0,
        benchmarkSeconds: curve[position],
        floorSeconds,
      };
    }

    const station = segment.exerciseName as HyroxStation;
    const feature = stationFeatures[station];
    const floorSeconds = reference.stations[station].floorSeconds;
    if (feature.medianSeconds != null) {
      const benchmark = reference.stations[station].benchmarkSeconds;
      // Fresh logged effort → race-equivalent (fatigue), then bound to a band
      // around the cohort median so a fast gym set stays a realistic race split
      // rather than surfacing the world-class floor.
      const raceEquiv = feature.medianSeconds * STATION_FATIGUE_FACTOR;
      const bounded = clamp(
        raceEquiv,
        MIN_PERSONAL_FRACTION * benchmark,
        MAX_PERSONAL_FRACTION * benchmark,
      );
      return {
        ...segment,
        estimatedSeconds: Math.max(Math.round(bounded), floorSeconds),
        basis: "logged" as const,
        sampleSize: feature.sampleSize,
        benchmarkSeconds: benchmark,
        floorSeconds,
      };
    }
    return {
      ...segment,
      estimatedSeconds: Math.round(reference.stations[station].benchmarkSeconds),
      basis: "benchmark" as const,
      sampleSize: 0,
      benchmarkSeconds: reference.stations[station].benchmarkSeconds,
      floorSeconds,
    };
  });

  // Sum the 16 segments PLUS the modeled transition (roxzone) time. The latter
  // is the key fix: the old deterministic finish omitted it entirely and so
  // systematically underestimated by several minutes.
  const segmentSum = baselineSegments.reduce(
    (total, segment) => total + segment.estimatedSeconds,
    0,
  );
  const deterministicFinishSeconds = segmentSum + reference.transitionTotalSeconds;

  const stationsWithData = HYROX_STATION_ORDER.reduce(
    (count, station) => count + (stationFeatures[station].sampleSize > 0 ? 1 : 0),
    0,
  );

  return {
    division,
    resolvedGender,
    genderAssumed,
    resolvedAgeGroup,
    ageGroupAssumed,
    weightUnit,
    runFeature,
    runsInferred,
    stationFeatures,
    baselineSegments,
    transitionSeconds: reference.transitionTotalSeconds,
    deterministicFinishSeconds,
    dataCompleteness: {
      stationsWithData,
      totalStations: TOTAL_STATIONS,
      hasRunData: runFeature.sampleSize > 0,
    },
  };
}
