import { getRaceReference, HYROX_STATION_ORDER } from "@shared/raceSpec";
import { describe, expect, it } from "vitest";

import type { LoggedExerciseSetWithDate } from "../../storage/shared";
import { buildRacePredictionFeatures, MIN_PERSONAL_FRACTION } from "./featureBuilder";

// Each set defaults to its own workoutLogId (one set = one session) so prior
// expectations hold; tests exercising session de-duplication pass a shared
// workoutLogId explicitly.
let setSeq = 0;
function set(
  exerciseName: string,
  fields: {
    time?: number | null;
    weight?: number | null;
    distance?: number | null;
    reps?: number | null;
    /** Per-row unit stamps (audit L4). Omitted = legacy (pre-stamp) row. */
    weightUnit?: string;
    distanceUnit?: string;
    date?: string;
    workoutLogId?: string;
  },
): LoggedExerciseSetWithDate {
  return {
    exerciseName,
    workoutLogId: fields.workoutLogId ?? `log-${setSeq++}`,
    time: fields.time ?? null,
    weight: fields.weight ?? null,
    distance: fields.distance ?? null,
    reps: fields.reps ?? null,
    weightUnit: fields.weightUnit ?? null,
    distanceUnit: fields.distanceUnit ?? null,
    date: fields.date ?? "2026-05-01",
  } as unknown as LoggedExerciseSetWithDate;
}

const NOW = new Date("2026-05-30T00:00:00Z");

// SkiErg station feature built from three full-station splits (240/252/270s);
// the caller assigns each split's session (workoutLogId) + date to exercise the
// session-grouping logic.
function skiergSessionFeature(splits: Array<{ workoutLogId: string; date: string }>) {
  const times = [4, 4.2, 4.5];
  const sets = splits.map((s, i) =>
    set("skierg", { time: times[i], distance: 1000, date: s.date, workoutLogId: s.workoutLogId }),
  );
  return buildRacePredictionFeatures(
    sets,
    { division: "open", gender: "male", weightUnit: "kg" },
    NOW,
  ).stationFeatures.skierg;
}

function expectedBenchmarkFinish(division: "open" | "pro", gender: "male" | "female"): number {
  const ref = getRaceReference(division, gender);
  const stations = HYROX_STATION_ORDER.reduce(
    (sum, s) => sum + ref.stations[s].benchmarkSeconds,
    0,
  );
  const runs = ref.runLegBenchmarkSeconds.reduce((sum, v) => sum + v, 0);
  // Finish now includes the modeled transition (roxzone) total.
  return runs + stations + ref.transitionTotalSeconds;
}

describe("buildRacePredictionFeatures", () => {
  it("falls back entirely to benchmarks with no logged data", () => {
    const features = buildRacePredictionFeatures([], {
      division: "open",
      gender: "male",
      weightUnit: "kg",
    });

    expect(features.dataCompleteness).toEqual({
      stationsWithData: 0,
      totalStations: 8,
      hasRunData: false,
    });
    expect(features.baselineSegments).toHaveLength(16);
    expect(features.baselineSegments.every((s) => s.basis === "benchmark")).toBe(true);
    expect(features.deterministicFinishSeconds).toBe(expectedBenchmarkFinish("open", "male"));
  });

  // audit H12. The set schema permits `time: 0` (z.number().min(0)), and the
  // projection guarded null and non-finite but not zero — so one untimed set
  // contributed a 0-second split, which then won `bestSeconds` outright and
  // dragged the median down. A 0 is "not timed", not "instant".
  it("drops a set logged with time 0 instead of projecting a 0-second split", () => {
    const features = buildRacePredictionFeatures(
      [
        set("run_1k", { time: 4, date: "2026-05-20" }), // 240s
        set("run_1k", { time: 5, date: "2026-05-22" }), // 300s
        set("run_1k", { time: 0, date: "2026-05-24" }), // never timed
      ],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );

    expect(features.runFeature.sampleSize).toBe(2);
    expect(features.runFeature.bestSeconds).toBe(240);
    expect(features.runFeature.medianSeconds).toBe(270);
  });

  it("drops a negative time the same way", () => {
    const features = buildRacePredictionFeatures(
      [
        set("run_1k", { time: 4, date: "2026-05-20" }),
        set("run_1k", { time: -3, date: "2026-05-22" }),
      ],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );

    expect(features.runFeature.sampleSize).toBe(1);
    expect(features.runFeature.bestSeconds).toBe(240);
  });

  it("uses logged run_1k median (in seconds) for run legs", () => {
    const features = buildRacePredictionFeatures(
      [
        set("run_1k", { time: 4, date: "2026-05-20" }), // 240s
        set("run_1k", { time: 5, date: "2026-05-22" }), // 300s
      ],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );

    expect(features.runFeature.sampleSize).toBe(2);
    expect(features.runFeature.bestSeconds).toBe(240);
    expect(features.runFeature.medianSeconds).toBe(270); // mean of 240 & 300
    expect(features.dataCompleteness.hasRunData).toBe(true);

    const runSegments = features.baselineSegments.filter((s) => s.kind === "run");
    expect(runSegments).toHaveLength(8);
    expect(runSegments.every((s) => s.basis === "logged")).toBe(true);
    // Race runs are anchored to real pacing: slower on average than the athlete's
    // FRESH 1 km median (fatigue), not faster than it.
    const runMean = runSegments.reduce((t, s) => t + s.estimatedSeconds, 0) / runSegments.length;
    expect(runMean).toBeGreaterThan(270); // slower than the fresh 4:30 median
    expect(runMean).toBeLessThan(270 * 1.3);
    // …while keeping the real shape: later runs stay slower than earlier ones.
    expect(runSegments[7].estimatedSeconds).toBeGreaterThan(runSegments[0].estimatedSeconds);
  });

  it("computes loadRatio from the standard converted into the athlete's unit", () => {
    // Open male wall ball = 6 kg. Athlete logs in lbs at ~13.2 lbs (≈ 6 kg).
    const standardKg = getRaceReference("open", "male").stations.wall_balls.loadKg!;
    const features = buildRacePredictionFeatures(
      [set("wall_balls", { time: 5, weight: standardKg * 2.20462, date: "2026-05-20" })],
      { division: "open", gender: "male", weightUnit: "lbs" },
      NOW,
    );

    const wallBalls = features.stationFeatures.wall_balls;
    expect(wallBalls.standardLoadUserUnit).toBeCloseTo(standardKg * 2.20462, 1);
    expect(wallBalls.loadRatio).toBeCloseTo(1, 2);
  });

  it("slows the estimate when trained lighter than standard, speeds it when heavier", () => {
    const standardKg = getRaceReference("open", "male").stations.wall_balls.loadKg!; // 6

    const lighter = buildRacePredictionFeatures(
      [set("wall_balls", { time: 5, weight: standardKg / 2, date: "2026-05-20" })], // ratio 0.5
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    const heavier = buildRacePredictionFeatures(
      [set("wall_balls", { time: 5, weight: standardKg * 2, date: "2026-05-20" })], // ratio 2
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );

    const lighterWallBalls = lighter.baselineSegments.find((s) => s.exerciseName === "wall_balls")!;
    const heavierWallBalls = heavier.baselineSegments.find((s) => s.exerciseName === "wall_balls")!;
    // Training lighter than standard predicts slower at race load than training
    // heavier (both stay bounded to the field-anchored band).
    expect(lighterWallBalls.estimatedSeconds).toBeGreaterThan(heavierWallBalls.estimatedSeconds);
  });

  it("flags genderAssumed and uses a blended reference when gender is withheld", () => {
    const features = buildRacePredictionFeatures([], {
      division: "open",
      gender: null,
      weightUnit: "kg",
    });
    expect(features.genderAssumed).toBe(true);
    expect(features.resolvedGender).toBeNull();
  });

  it("computes recency from the most recent logged set", () => {
    const features = buildRacePredictionFeatures(
      [
        set("sled_push", { time: 3, date: "2026-05-10" }),
        set("sled_push", { time: 3, date: "2026-05-25" }),
      ],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    expect(features.stationFeatures.sled_push.lastTrainedDaysAgo).toBe(5); // 2026-05-25 → 2026-05-30
  });

  it("projects an in-band partial interval to the full station via the power law", () => {
    // 500 m SkiErg in 2:00 → 1000 m via Riegel: 120s * 2^1.06 ≈ 250s
    // (slightly slower than the naive linear 240s, as pace fades over distance).
    const features = buildRacePredictionFeatures(
      [set("skierg", { time: 2, distance: 500, date: "2026-05-20" })],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    expect(features.stationFeatures.skierg.medianSeconds).toBeCloseTo(250, 0);
  });

  it("drops an out-of-band tiny interval and falls back to the benchmark", () => {
    // A 250 m SkiErg interval (0.25× the 1000 m station) is too short to trust,
    // so it's dropped and the station uses its division benchmark instead.
    const features = buildRacePredictionFeatures(
      [set("skierg", { time: 1, distance: 250, date: "2026-05-20" })],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    expect(features.stationFeatures.skierg.medianSeconds).toBeNull();
    const ski = features.baselineSegments.find((s) => s.exerciseName === "skierg");
    expect(ski?.basis).toBe("benchmark");
    expect(ski?.estimatedSeconds).toBe(
      getRaceReference("open", "male").stations.skierg.benchmarkSeconds,
    );
  });

  it("projects an in-band partial rep set to the full station via the power law", () => {
    // 50 wall balls in 2:30 → 100 reps via Riegel: 150s * 2^1.06 ≈ 313s.
    const features = buildRacePredictionFeatures(
      [set("wall_balls", { time: 2.5, reps: 50, date: "2026-05-20" })],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    expect(features.stationFeatures.wall_balls.medianSeconds).toBeCloseTo(150 * 2 ** 1.06, 1);
  });

  it("projects a load-grind station with a steeper exponent than endurance work", () => {
    // Sled push fatigues on load/mechanics faster than an erg, so it uses 1.10,
    // not Riegel's endurance 1.06. A 25 m effort (half the 50 m station) in 2:00
    // projects to 120s * 2^1.10 — slower than the 120s * 2^1.06 an endurance
    // station would yield from the same partial effort.
    const target = getRaceReference("open", "male").stations.sled_push.distanceMeters!;
    const features = buildRacePredictionFeatures(
      [set("sled_push", { time: 2, distance: target / 2, date: "2026-05-20" })],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    expect(features.stationFeatures.sled_push.medianSeconds).toBeCloseTo(120 * 2 ** 1.1, 1);
    expect(120 * 2 ** 1.1).toBeGreaterThan(120 * 2 ** 1.06);
  });

  it("counts repeated sets in one session as a single independent sample", () => {
    // Three full-station SkiErg intervals (240/252/270s) in the SAME workout are
    // correlated, so they collapse to one sample at the session median (252s);
    // best stays the fastest single split (240s).
    const skierg = skiergSessionFeature([
      { workoutLogId: "w1", date: "2026-05-20" },
      { workoutLogId: "w1", date: "2026-05-20" },
      { workoutLogId: "w1", date: "2026-05-20" },
    ]);
    expect(skierg.sampleSize).toBe(1);
    expect(skierg.medianSeconds).toBeCloseTo(252, 0);
    expect(skierg.bestSeconds).toBeCloseTo(240, 0);
  });

  it("counts the same efforts across separate sessions as independent samples", () => {
    // Identical splits, one per workout → three independent samples.
    const skierg = skiergSessionFeature([
      { workoutLogId: "w1", date: "2026-05-18" },
      { workoutLogId: "w2", date: "2026-05-20" },
      { workoutLogId: "w3", date: "2026-05-22" },
    ]);
    expect(skierg.sampleSize).toBe(3);
    expect(skierg.medianSeconds).toBeCloseTo(252, 0);
  });

  it("converts feet-stored distance for miles users before projecting", () => {
    // LEGACY (unstamped) row, so the athlete's current preference decides: a
    // miles user's full 1 km SkiErg is stored as ~3281 ft. Converted to meters
    // it's a full-station effort (~unchanged), NOT a 3281 m effort that would be
    // dropped/understated. Logged 4:00 → stays ≈ 4:00.
    const fullStationFeet = 1000 * 3.28084;
    const features = buildRacePredictionFeatures(
      [set("skierg", { time: 4, distance: fullStationFeet, date: "2026-05-20" })],
      { division: "open", gender: "male", weightUnit: "kg", distanceUnit: "miles" },
      NOW,
    );
    expect(features.stationFeatures.skierg.medianSeconds).toBeCloseTo(240, 0);
  });

  it("reads a stamped metric distance under its stamp after a switch to miles", () => {
    // The L4 drift this module used to have: 500 m SkiErg intervals logged on
    // metric carry distance_unit "m". After the athlete switches to miles the
    // stamp must win over the preference — the profile-only read took the 500
    // as 500 ft (~152 m), fell below the 0.5× trust band, and silently dropped
    // the athlete's own data in favor of the cohort benchmark.
    const features = buildRacePredictionFeatures(
      [set("skierg", { time: 2, distance: 500, distanceUnit: "m", date: "2026-05-20" })],
      { division: "open", gender: "male", weightUnit: "kg", distanceUnit: "miles" },
      NOW,
    );
    // Same projection as under a metric profile: 120s × 2^1.06 ≈ 250s.
    expect(features.stationFeatures.skierg.medianSeconds).toBeCloseTo(250, 0);
    const ski = features.baselineSegments.find((s) => s.exerciseName === "skierg");
    expect(ski?.basis).toBe("logged");
  });

  it("reads a stamped feet distance under its stamp after a switch to km", () => {
    // The reverse switch: a full-station SkiErg stored as ~3281 ft while on
    // miles, read after switching to km. The profile-only read took it as a
    // 3281 m effort (3.28× the station) and dropped it out of the trust band.
    const fullStationFeet = 1000 * 3.28084;
    const features = buildRacePredictionFeatures(
      [
        set("skierg", {
          time: 4,
          distance: fullStationFeet,
          distanceUnit: "ft",
          date: "2026-05-20",
        }),
      ],
      { division: "open", gender: "male", weightUnit: "kg", distanceUnit: "km" },
      NOW,
    );
    expect(features.stationFeatures.skierg.medianSeconds).toBeCloseTo(240, 0);
  });

  it("converts a stamped kg load into a lbs athlete's unit before the load ratio", () => {
    // 6 kg (the open-male wall-ball standard) logged while on kg, read after a
    // switch to lbs: the stamp converts it to ≈13 lbs so loadRatio ≈ 1, instead
    // of comparing the raw 6 against the ≈13.2 lbs standard (ratio ≈ 0.45).
    const standardKg = getRaceReference("open", "male").stations.wall_balls.loadKg!;
    const features = buildRacePredictionFeatures(
      [set("wall_balls", { time: 5, weight: standardKg, weightUnit: "kg", date: "2026-05-20" })],
      { division: "open", gender: "male", weightUnit: "lbs" },
      NOW,
    );
    const wallBalls = features.stationFeatures.wall_balls;
    expect(wallBalls.loggedLoadUserUnit).toBeCloseTo(standardKg * 2.20462, 0);
    expect(wallBalls.loadRatio).toBeCloseTo(1, 1);
  });

  it("takes the heaviest load across mixed-stamp rows in one unit", () => {
    // For a kg athlete, 100 kg (stamped kg) beats 180 lbs (stamped lbs ≈ 81.6 kg)
    // even though 180 is the bigger raw number.
    const features = buildRacePredictionFeatures(
      [
        set("farmers_carry", { time: 2, weight: 100, weightUnit: "kg", date: "2026-05-20" }),
        set("farmers_carry", { time: 2, weight: 180, weightUnit: "lbs", date: "2026-05-22" }),
      ],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    expect(features.stationFeatures.farmers_carry.loggedLoadUserUnit).toBeCloseTo(100, 0);
  });

  // M-NEW-5 (MATHEMATICAL_AUDIT_2026-10-18): the load ratio adjusts the timed
  // splits, so it must come from the sets that produced them.
  it("reads the load only from the sets whose time counted", () => {
    const profile = { division: "open", gender: "male", weightUnit: "kg" } as const;
    const timed = set("sled_push", {
      time: 2.75,
      weight: 102,
      distance: 50,
      distanceUnit: "m",
      date: "2026-05-20",
    });
    const sledSplit = (sets: LoggedExerciseSetWithDate[]) => {
      const features = buildRacePredictionFeatures(sets, profile, NOW);
      return {
        load: features.stationFeatures.sled_push.loggedLoadUserUnit,
        seconds: features.baselineSegments.find((s) => s.exerciseName === "sled_push")
          ?.estimatedSeconds,
      };
    };
    const alone = sledSplit([timed]);
    const withHeavyWork = sledSplit([
      timed,
      // Untimed heavy work, and a timed 15 m push outside the 0.5-2x trust band.
      set("sled_push", { weight: 220, distance: 15, distanceUnit: "m", date: "2026-05-22" }),
      set("sled_push", {
        time: 0.5,
        weight: 220,
        distance: 15,
        distanceUnit: "m",
        date: "2026-05-24",
      }),
    ]);

    expect(alone.load).toBe(102);
    // 165 s x (1 + 0.25 x (1 - 102/152)) x 1.10, lighter than standard.
    expect(alone.seconds).toBe(196);
    expect(withHeavyWork).toEqual(alone);
  });

  it("scales each split by the weight it was done at, not by the heaviest of them all", () => {
    const push = (day: number, seconds: number, weight: number) =>
      set("sled_push", {
        time: seconds / 60,
        weight,
        distance: 50,
        distanceUnit: "m",
        workoutLogId: `sled-${day}`,
        date: `2026-05-${day}`,
      });
    const predict = (sets: LoggedExerciseSetWithDate[]) => {
      const features = buildRacePredictionFeatures(
        sets,
        { division: "open", gender: "male", weightUnit: "kg" },
        NOW,
      );
      return { sled: features.stationFeatures.sled_push, finish: features.deterministicFinishSeconds };
    };
    const usual = [push(10, 170, 100), push(12, 170, 100), push(14, 170, 100), push(16, 170, 100)];
    const before = predict(usual);
    const after = predict([...usual, push(18, 280, 200)]);

    // 170 s x (1 + 0.25 x (1 - 100/152)): lighter than the 152 kg standard.
    expect(before.sled.medianSeconds).toBeCloseTo(184.5, 1);
    // A slower, heavier session used to take its own discount off the other
    // four, and 31 s off the finish.
    expect(after.sled).toMatchObject({ sampleSize: 5, loggedLoadUserUnit: 200 });
    expect(after.sled.medianSeconds).toBeCloseTo(184.5, 1);
    expect(after.finish).toBe(before.finish);

    // On its own it is the same effort as 258 s at the standard weight.
    expect(predict([push(18, 280, 200)]).sled.medianSeconds).toBeCloseTo(257.9, 1);
  });

  it("takes a split logged without a weight as it is", () => {
    const features = buildRacePredictionFeatures(
      [
        set("sled_push", { time: 3, workoutLogId: "a", date: "2026-05-20" }),
        set("sled_push", { time: 3, weight: 152, workoutLogId: "b", date: "2026-05-22" }),
      ],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    expect(features.stationFeatures.sled_push.medianSeconds).toBeCloseTo(180, 5);
  });

  it("bounds an impossibly fast logged split to the field-anchored floor", () => {
    // A 0:48 SkiErg logged without a distance must not surface as a 1000 m split.
    const features = buildRacePredictionFeatures(
      [set("skierg", { time: 0.8, date: "2026-05-20" })],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    const ski = features.baselineSegments.find((s) => s.exerciseName === "skierg")!;
    expect(ski.basis).toBe("logged");
    // Bounded to MIN_PERSONAL_FRACTION × the cohort median (a realistic fast
    // split), which sits above the world-class floor — not at it.
    expect(ski.estimatedSeconds).toBe(Math.round(MIN_PERSONAL_FRACTION * ski.benchmarkSeconds));
    expect(ski.estimatedSeconds).toBeGreaterThan(ski.floorSeconds);
  });

  it("includes the cohort transition (roxzone) total in the deterministic finish", () => {
    const features = buildRacePredictionFeatures([], {
      division: "open",
      gender: "male",
      weightUnit: "kg",
    });
    const segmentSum = features.baselineSegments.reduce((t, s) => t + s.estimatedSeconds, 0);
    expect(features.transitionSeconds).toBeGreaterThan(0);
    expect(features.deterministicFinishSeconds).toBe(segmentSum + features.transitionSeconds);
  });

  it("uses the athlete's age-group cohort when it exists, else falls back to all ages", () => {
    const withAge = buildRacePredictionFeatures(
      [],
      { division: "open", gender: "male", weightUnit: "kg", ageGroup: "30-34" },
      NOW,
    );
    expect(withAge.resolvedAgeGroup).toBe("30-34");
    expect(withAge.ageGroupAssumed).toBe(false);

    const noAge = buildRacePredictionFeatures(
      [],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    expect(noAge.resolvedAgeGroup).toBeNull();
    expect(noAge.ageGroupAssumed).toBe(true);
  });

  it("exposes the cohort benchmark on every baseline segment", () => {
    const features = buildRacePredictionFeatures(
      [],
      { division: "open", gender: "male", weightUnit: "kg" },
      NOW,
    );
    expect(features.baselineSegments).toHaveLength(16);
    expect(features.baselineSegments.every((s) => s.benchmarkSeconds > 0)).toBe(true);
    const wallBalls = features.baselineSegments.find((s) => s.exerciseName === "wall_balls")!;
    expect(wallBalls.benchmarkSeconds).toBe(
      getRaceReference("open", "male").stations.wall_balls.benchmarkSeconds,
    );
  });
});
