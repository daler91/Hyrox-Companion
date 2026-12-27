import { minutes } from "@shared/units";
import { describe, expect, it } from "vitest";

import { makeExerciseSet as makeSet, makeTimelineEntry as makeEntry } from "./testFixtures";
import {
  calculateTrainingStats,
  collectRecentMisses,
  collectRecentSkips,
  collectRecentWorkouts,
  countCompletedThrough,
  getExerciseBreakdown,
  getStructuredExerciseStats,
} from "./trainingStats";
import type { TimelineEntry } from "./types";

const COMPLETED = "completed" as const;
const PLANNED = "planned" as const;
const MISSED = "missed" as const;
const SKIPPED = "skipped" as const;

const BACK_SQUAT = "back_squat";
const RUNNING = "running";
const ROWING = "rowing";
const DATE_A = "2026-01-01";
/** What marks an entry as the plan's: its tier. Without one, a logged workout is an extra. */
const PLANNED_SESSION = { priority: "supporting" } as const;
const KG_KM = { weightUnit: "kg", distanceUnit: "km" } as const;
const LBS_MILES = { weightUnit: "lbs", distanceUnit: "miles" } as const;

describe("calculateTrainingStats", () => {
  it("returns all-zero stats for an empty timeline", () => {
    const stats = calculateTrainingStats([]);
    expect(stats).toEqual({
      completedWorkouts: 0,
      plannedWorkouts: 0,
      missedWorkouts: 0,
      skippedWorkouts: 0,
      letGoWorkouts: 0,
      totalWorkouts: 0,
      completionRate: null,
      completedDates: new Set(),
    });
  });

  it("counts a missed session the athlete let go apart, outside the completion rate", () => {
    const stats = calculateTrainingStats([
      makeEntry({ ...PLANNED_SESSION, status: COMPLETED }),
      makeEntry({ ...PLANNED_SESSION, status: COMPLETED }),
      makeEntry({ ...PLANNED_SESSION, status: COMPLETED }),
      makeEntry({ status: MISSED }),
      makeEntry({ status: MISSED, recovery: "let_go" }),
    ]);
    expect(stats.missedWorkouts).toBe(1);
    expect(stats.letGoWorkouts).toBe(1);
    // 3 of 4: the let-go day is not in the denominator.
    expect(stats.completionRate).toBe(75);
    expect(stats.totalWorkouts).toBe(5);
  });

  it("counts no rest day: five sessions done out of five is 100%, with none missed", () => {
    const rest = { type: "planned" as const, focus: "Rest", mainWorkout: "Complete rest or light walk" };
    const stats = calculateTrainingStats([
      ...Array.from({ length: 5 }, () => makeEntry({ ...PLANNED_SESSION, status: COMPLETED })),
      makeEntry({ ...rest, status: MISSED }),
      makeEntry({ ...rest, status: MISSED }),
      makeEntry({ ...rest, status: PLANNED }),
      makeEntry({ ...rest, status: SKIPPED }),
    ]);
    expect(stats).toMatchObject({
      completedWorkouts: 5,
      plannedWorkouts: 0,
      missedWorkouts: 0,
      skippedWorkouts: 0,
      totalWorkouts: 5,
      completionRate: 100,
    });
  });

  it("still counts a session the athlete logged and called recovery", () => {
    const stats = calculateTrainingStats([
      makeEntry({ type: "logged", status: COMPLETED, focus: "Recovery", mainWorkout: "30 min easy spin" }),
    ]);
    expect(stats.completedWorkouts).toBe(1);
  });

  it("counts each status bucket and totals them", () => {
    const stats = calculateTrainingStats([
      makeEntry({ status: COMPLETED, date: "2026-01-01" }),
      makeEntry({ status: COMPLETED, date: "2026-01-02" }),
      makeEntry({ status: COMPLETED, date: "2026-01-03" }),
      makeEntry({ status: PLANNED }),
      makeEntry({ status: PLANNED }),
      makeEntry({ status: MISSED }),
      makeEntry({ status: SKIPPED }),
    ]);
    expect(stats.completedWorkouts).toBe(3);
    expect(stats.plannedWorkouts).toBe(2);
    expect(stats.missedWorkouts).toBe(1);
    expect(stats.skippedWorkouts).toBe(1);
    expect(stats.totalWorkouts).toBe(7);
  });

  it("excludes planned workouts from the completion-rate denominator", () => {
    // denominator = completed + missed + skipped = 3; planned is ignored.
    const stats = calculateTrainingStats([
      makeEntry({ ...PLANNED_SESSION, status: COMPLETED }),
      makeEntry({ ...PLANNED_SESSION, status: COMPLETED }),
      makeEntry({ ...PLANNED_SESSION, status: COMPLETED }),
      makeEntry({ status: PLANNED }),
      makeEntry({ status: PLANNED }),
      makeEntry({ status: PLANNED }),
    ]);
    expect(stats.completionRate).toBe(100);
  });

  it("rounds the completion rate to the nearest whole percent", () => {
    // 2 completed of 3 counted = 66.67% -> 67.
    const stats = calculateTrainingStats([
      makeEntry({ ...PLANNED_SESSION, status: COMPLETED }),
      makeEntry({ ...PLANNED_SESSION, status: COMPLETED }),
      makeEntry({ status: MISSED }),
    ]);
    expect(stats.completionRate).toBe(67);
  });

  it("reports no completion rate, rather than 0%, when nothing has come due", () => {
    const stats = calculateTrainingStats([
      makeEntry({ status: PLANNED }),
      makeEntry({ status: PLANNED }),
    ]);
    expect(stats.completionRate).toBeNull();
  });

  it("rates the plan's sessions alone, however much was done beside the plan", () => {
    const missed = Array.from({ length: 5 }, () => makeEntry({ type: "planned", status: MISSED }));
    const extra = Array.from({ length: 5 }, () => makeEntry({ status: COMPLETED }));

    // Read as 50%, where the weekly email says 0%.
    expect(calculateTrainingStats([...missed, ...extra])).toMatchObject({
      completedWorkouts: 5,
      missedWorkouts: 5,
      completionRate: 0,
    });
    // An athlete with no plan has no rate.
    expect(calculateTrainingStats(extra).completionRate).toBeNull();
  });

  it("counts no walk: neither a workout nor a day of the streak", () => {
    const walk = (day: number, overrides: Partial<TimelineEntry> = {}) =>
      makeEntry({ date: `2026-01-0${day}`, countsAsTraining: false, ...overrides });

    const walksOnly = calculateTrainingStats([walk(1), walk(2), walk(3)]);
    expect(walksOnly).toMatchObject({ completedWorkouts: 0, totalWorkouts: 0, completionRate: null });
    expect(walksOnly.completedDates).toEqual(new Set());

    // One that did a session the plan asked for: the session is done, as the
    // weekly email counts it, and it is still no training.
    const forThePlan = calculateTrainingStats([
      walk(1, PLANNED_SESSION),
      makeEntry({ type: "planned", status: MISSED }),
    ]);
    expect(forThePlan).toMatchObject({ completedWorkouts: 0, completionRate: 50 });
    expect(forThePlan.completedDates).toEqual(new Set());
  });

  it("collects de-duplicated completed dates", () => {
    const stats = calculateTrainingStats([
      makeEntry({ status: COMPLETED, date: "2026-01-01" }),
      makeEntry({ status: COMPLETED, date: "2026-01-01" }),
      makeEntry({ status: COMPLETED, date: "2026-01-02" }),
    ]);
    expect(stats.completedDates).toEqual(new Set(["2026-01-01", "2026-01-02"]));
  });

  it("counts a completed workout with a blank date but omits it from completedDates", () => {
    const stats = calculateTrainingStats([
      makeEntry({ status: COMPLETED, date: DATE_A }),
      makeEntry({ status: COMPLETED, date: "" }),
    ]);
    expect(stats.completedWorkouts).toBe(2);
    expect(stats.completedDates).toEqual(new Set([DATE_A]));
  });

  it("silently ignores a status outside the known set (untravelled fallthrough)", () => {
    const stats = calculateTrainingStats([
      makeEntry({ ...PLANNED_SESSION, status: COMPLETED }),
      // A future/unknown status lands in no bucket and is excluded from the total.
      { ...makeEntry(), status: "in_progress" as unknown as TimelineEntry["status"] },
    ]);
    expect(stats.completedWorkouts).toBe(1);
    expect(stats.totalWorkouts).toBe(1);
  });
});

// AI11 (CODEBASE_ANALYSIS_2026-10-03): the experience level's input.
describe("countCompletedThrough", () => {
  it("counts completed sessions up to today, never planned or future-dated ones", () => {
    const timeline = [
      makeEntry({ status: COMPLETED, date: "2026-01-01" }),
      makeEntry({ status: COMPLETED, date: "2026-01-05" }),
      makeEntry({ status: MISSED, date: "2026-01-03" }),
      makeEntry({ status: SKIPPED, date: "2026-01-04" }),
      makeEntry({ status: PLANNED, date: "2026-01-06" }),
      makeEntry({ status: PLANNED, date: "2026-03-01" }),
      makeEntry({ status: COMPLETED, date: "2026-01-06" }),
    ];
    expect(countCompletedThrough(timeline, "2026-01-05")).toBe(2);
    expect(calculateTrainingStats(timeline).totalWorkouts).toBe(7);
  });
});

describe("getExerciseBreakdown", () => {
  it("counts a single functional exercise found in the focus", () => {
    expect(getExerciseBreakdown([makeEntry({ focus: "Morning running drills" })])).toEqual({
      [RUNNING]: 1,
    });
  });

  it("counts each distinct functional exercise in one focus", () => {
    expect(getExerciseBreakdown([makeEntry({ focus: "running rowing wall balls" })])).toEqual({
      [RUNNING]: 1,
      [ROWING]: 1,
      "wall balls": 1,
    });
  });

  it("de-duplicates repeated matches within a focus (case-insensitive)", () => {
    expect(
      getExerciseBreakdown([makeEntry({ focus: "Running running RUNNING intervals" })]),
    ).toEqual({
      [RUNNING]: 1,
    });
  });

  it("distinguishes overlapping prefixes like 'sled push' and 'sled pull'", () => {
    expect(getExerciseBreakdown([makeEntry({ focus: "sled push then sled pull" })])).toEqual({
      "sled push": 1,
      "sled pull": 1,
    });
  });

  it("uses the whole focus as the key when no functional exercise matches", () => {
    expect(getExerciseBreakdown([makeEntry({ focus: "Yoga Flow" })])).toEqual({ "Yoga Flow": 1 });
  });

  it("suppresses the whole-focus fallback once any functional exercise matches", () => {
    expect(getExerciseBreakdown([makeEntry({ focus: "Easy running recovery" })])).toEqual({
      [RUNNING]: 1,
    });
  });

  it("accumulates the same exercise across multiple completed entries", () => {
    expect(
      getExerciseBreakdown([makeEntry({ focus: RUNNING }), makeEntry({ focus: RUNNING })]),
    ).toEqual({ [RUNNING]: 2 });
  });

  it("ignores non-completed entries", () => {
    expect(getExerciseBreakdown([makeEntry({ status: PLANNED, focus: RUNNING })])).toEqual({});
  });

  it("ignores completed entries with an empty focus", () => {
    expect(getExerciseBreakdown([makeEntry({ focus: "" })])).toEqual({});
  });

  it("resets the shared regex between entries so a later match is not skipped", () => {
    // Regression guard for the module-level global regex's lastIndex. If the
    // reset were missing, "Rowing" would miss its match and fall back to the
    // original-case key "Rowing" instead of the lowercased "rowing".
    expect(
      getExerciseBreakdown([
        makeEntry({ focus: "long warmup before running" }),
        makeEntry({ focus: "Rowing" }),
      ]),
    ).toEqual({ [RUNNING]: 1, [ROWING]: 1 });
  });

  it("keeps results isolated across separate calls", () => {
    expect(getExerciseBreakdown([makeEntry({ focus: RUNNING })])).toEqual({ [RUNNING]: 1 });
    expect(getExerciseBreakdown([makeEntry({ focus: ROWING })])).toEqual({ [ROWING]: 1 });
  });
});

describe("collectRecentWorkouts", () => {
  it("returns an empty list for an empty timeline", () => {
    expect(collectRecentWorkouts([])).toEqual([]);
  });

  it("includes only completed entries that have a date", () => {
    const recent = collectRecentWorkouts([
      makeEntry({ status: COMPLETED, date: "2026-02-01" }),
      makeEntry({ status: PLANNED, date: "2026-02-02" }),
      makeEntry({ status: MISSED, date: "2026-02-03" }),
      makeEntry({ status: SKIPPED, date: "2026-02-04" }),
      makeEntry({ status: COMPLETED, date: "" }),
    ]);
    expect(recent).toHaveLength(1);
    expect(recent[0].date).toBe("2026-02-01");
  });

  it("sorts completed workouts by date descending", () => {
    const recent = collectRecentWorkouts([
      makeEntry({ date: "2026-01-01" }),
      makeEntry({ date: "2026-03-01" }),
      makeEntry({ date: "2026-02-01" }),
    ]);
    expect(recent.map((w) => w.date)).toEqual(["2026-03-01", "2026-02-01", "2026-01-01"]);
  });

  it("preserves input order for entries sharing the same date (stable sort)", () => {
    const recent = collectRecentWorkouts([
      makeEntry({ date: DATE_A, focus: "first" }),
      makeEntry({ date: DATE_A, focus: "second" }),
    ]);
    expect(recent.map((w) => w.focus)).toEqual(["first", "second"]);
  });

  it("defaults empty focus and mainWorkout to empty strings and maps notes to athleteNote", () => {
    const recent = collectRecentWorkouts([
      makeEntry({ focus: "", mainWorkout: "", notes: "felt good", rpe: 8, duration: 60 }),
    ]);
    expect(recent[0]).toMatchObject({
      focus: "",
      mainWorkout: "",
      athleteNote: "felt good",
      rpe: 8,
      duration: 60,
      status: COMPLETED,
    });
  });

  it("leaves exerciseDetails undefined when the entry has no exercise sets", () => {
    const recent = collectRecentWorkouts([makeEntry()]);
    expect(recent[0].exerciseDetails).toBeUndefined();
  });

  it("maps the relevant fields of each exercise set", () => {
    const recent = collectRecentWorkouts([
      makeEntry({
        exerciseSets: [
          makeSet({
            exerciseName: BACK_SQUAT,
            customLabel: "heavy",
            category: "strength",
            setNumber: 2,
            reps: 5,
            weight: 100,
            distance: 10,
            time: minutes(20),
            notes: "deep",
            sortOrder: 3,
            weightUnit: "kg",
            distanceUnit: "m",
          }),
        ],
      }),
    ]);
    // The stamp rides along so the prompt formatter can convert (AI9).
    expect(recent[0].exerciseDetails).toEqual([
      {
        exerciseName: BACK_SQUAT,
        customLabel: "heavy",
        category: "strength",
        setNumber: 2,
        reps: 5,
        weight: 100,
        distance: 10,
        time: 20,
        notes: "deep",
        sortOrder: 3,
        weightUnit: "kg",
        distanceUnit: "m",
      },
    ]);
  });
});

describe("getStructuredExerciseStats", () => {
  const structuredStats = (timeline: TimelineEntry[]) => getStructuredExerciseStats(timeline, KG_KM);

  it("returns undefined when no entries have exercise sets", () => {
    expect(structuredStats([makeEntry()])).toBeUndefined();
  });

  it("returns undefined for an empty timeline", () => {
    expect(structuredStats([])).toBeUndefined();
  });

  it("returns undefined when a completed entry has an empty exercise-set array", () => {
    expect(structuredStats([makeEntry({ exerciseSets: [] })])).toBeUndefined();
  });

  it("ignores exercise sets on non-completed entries", () => {
    expect(
      structuredStats([
        makeEntry({ status: PLANNED, exerciseSets: [makeSet({ reps: 5 })] }),
      ]),
    ).toBeUndefined();
  });

  it("aggregates count, max weight, max distance, best time and average reps", () => {
    const stats = structuredStats([
      makeEntry({
        exerciseSets: [
          makeSet({ reps: 10, weight: 100, distance: 200, time: minutes(40) }),
          makeSet({ reps: 20, weight: 120, distance: 200, time: minutes(30) }),
        ],
      }),
    ]);
    expect(stats?.[BACK_SQUAT]).toEqual({
      count: 2,
      maxWeight: 120,
      maxDistance: 200,
      bestTime: 30,
      avgReps: 15,
    });
  });

  it("treats zero-valued weight/distance/time as absent (falsy guards)", () => {
    const stats = structuredStats([
      makeEntry({
        exerciseSets: [
          makeSet({ weight: 0, distance: 0, time: minutes(0), reps: 10 }),
          makeSet({ weight: 80, distance: 100, time: minutes(25), reps: 10 }),
        ],
      }),
    ]);
    expect(stats?.[BACK_SQUAT]).toEqual({
      count: 2,
      maxWeight: 80,
      maxDistance: 100,
      bestTime: 25,
      avgReps: 10,
    });
  });

  it("keeps the existing max/min when later sets do not beat them", () => {
    const stats = structuredStats([
      makeEntry({
        exerciseSets: [
          makeSet({ reps: 10, weight: 120, distance: 200, time: minutes(30) }),
          makeSet({ reps: 10, weight: 100, distance: 200, time: minutes(40) }),
        ],
      }),
    ]);
    expect(stats?.[BACK_SQUAT]).toEqual({
      count: 2,
      maxWeight: 120,
      maxDistance: 200,
      bestTime: 30,
      avgReps: 10,
    });
  });

  it("tracks distinct exercises independently", () => {
    const stats = structuredStats([
      makeEntry({
        exerciseSets: [
          makeSet({ exerciseName: BACK_SQUAT, reps: 5 }),
          makeSet({ exerciseName: "deadlift", reps: 3 }),
        ],
      }),
    ]);
    expect(stats?.[BACK_SQUAT]?.count).toBe(1);
    expect(stats?.deadlift?.count).toBe(1);
  });

  // M-NEW-2 (MATHEMATICAL_AUDIT_2026-10-18): the stats kept their own copy of
  // the bests and a running average, and each went wrong in its own way.
  it("averages reps over the sets that have reps, while counting every set", () => {
    // The null-rep set used to bump the denominator: round((10*2 + 20) / 3) = 13.
    const stats = structuredStats([
      makeEntry({
        exerciseSets: [makeSet({ reps: 10 }), makeSet({ reps: null }), makeSet({ reps: 20 })],
      }),
    ]);
    expect(stats?.[BACK_SQUAT]?.count).toBe(3);
    expect(stats?.[BACK_SQUAT]?.avgReps).toBe(15);
  });

  it("averages reps once, so a later improvement still moves it", () => {
    // Rounded at every step, the average froze at 10 from the third set on.
    const stats = structuredStats([
      makeEntry({ exerciseSets: [10, 10, 11, 11, 11, 11, 11].map((reps) => makeSet({ reps })) }),
    ]);
    expect(stats?.[BACK_SQUAT]?.avgReps).toBe(11); // 75 / 7 = 10.71
  });

  it("takes a hold's longest time as its best", () => {
    const stats = structuredStats([
      makeEntry({
        exerciseSets: [0.5, 1, 0.33].map((time) =>
          makeSet({ exerciseName: "plank", category: "strength", time: minutes(time) }),
        ),
      }),
    ]);
    expect(stats?.plank?.bestTime).toBe(1);
  });

  it("compares a time only with times for the same distance", () => {
    const row = (workoutLogId: string, date: string, distance: number, time: number) =>
      makeEntry({
        date,
        exerciseSets: [makeSet({ workoutLogId, exerciseName: ROWING, category: "functional", distance, time: minutes(time), distanceUnit: "m" })],
      });
    const stats = structuredStats([
      row("wl-1", "2026-01-01", 1000, 4),
      row("wl-2", "2026-01-08", 1000, 3.9),
      // A 250 m piece is not a faster row than 1000 m in 3:54.
      row("wl-3", "2026-01-15", 250, 0.9),
    ]);
    expect(stats?.[ROWING]?.bestTime).toBe(3.9);
    expect(stats?.[ROWING]?.maxDistance).toBe(1000);
  });

  it("keeps each custom exercise apart, by its label", () => {
    const stats = structuredStats([
      makeEntry({
        exerciseSets: [
          makeSet({ exerciseName: "custom", customLabel: "Hip Thrust", reps: 5, weight: 150 }),
          makeSet({ exerciseName: "custom", customLabel: "Lateral Raise", reps: 10, weight: 12 }),
        ],
      }),
    ]);
    expect(stats).toEqual({
      "custom:Hip Thrust": { count: 1, maxWeight: 150, avgReps: 5 },
      "custom:Lateral Raise": { count: 1, maxWeight: 12, avgReps: 10 },
    });
  });
  // AI9 (CODEBASE_ANALYSIS_2026-10-03): each row is converted through its L4
  // stamp into the athlete's current units BEFORE the max, so the best is
  // picked and labelled in one unit.
  it("reports a kg-stamped max in lbs for an athlete who has switched", () => {
    const stats = getStructuredExerciseStats(
      [makeEntry({ exerciseSets: [makeSet({ reps: 5, weight: 140, weightUnit: "kg" })] })],
      LBS_MILES,
    );
    expect(stats?.[BACK_SQUAT]?.maxWeight).toBe(309);
  });

  it("compares rows across a unit switch in one unit", () => {
    // Raw, 300 (lbs) beats 140 (kg); in lbs, 309 beats 300.
    const stats = getStructuredExerciseStats(
      [
        makeEntry({
          exerciseSets: [
            makeSet({ reps: 5, weight: 140, weightUnit: "kg", distance: 1000, distanceUnit: "m" }),
            makeSet({ reps: 5, weight: 300, weightUnit: "lbs", distance: 3000, distanceUnit: "ft" }),
          ],
        }),
      ],
      LBS_MILES,
    );
    expect(stats?.[BACK_SQUAT]).toMatchObject({ maxWeight: 309, maxDistance: 3281 });
  });

  it("reads a legacy (unstamped) row as the current unit, as before L4", () => {
    const stats = getStructuredExerciseStats(
      [makeEntry({ exerciseSets: [makeSet({ reps: 5, weight: 140 })] })],
      LBS_MILES,
    );
    expect(stats?.[BACK_SQUAT]?.maxWeight).toBe(140);
  });
});

describe("collectRecentSkips", () => {
  it("collects only skipped days whose reason the athlete volunteered", () => {
    const skips = collectRecentSkips([
      makeEntry({ status: SKIPPED, date: "2026-01-10", focus: "Intervals", skipReason: "injured" }),
      // Reasonless skip: the athlete chose not to explain — no coaching signal.
      makeEntry({ status: SKIPPED, date: "2026-01-11", focus: "Long Run" }),
      makeEntry({ status: COMPLETED, date: "2026-01-12", focus: "Strength" }),
      makeEntry({ status: MISSED, date: "2026-01-13", focus: "Tempo" }),
    ]);

    expect(skips).toEqual([{ date: "2026-01-10", focus: "Intervals", reason: "injured" }]);
  });

  it("returns newest first, capped at five", () => {
    const skips = collectRecentSkips(
      Array.from({ length: 8 }, (_, i) =>
        makeEntry({
          status: SKIPPED,
          date: `2026-01-${String(i + 1).padStart(2, "0")}`,
          skipReason: "schedule",
        }),
      ),
    );

    expect(skips).toHaveLength(5);
    expect(skips![0].date).toBe("2026-01-08");
    expect(skips![4].date).toBe("2026-01-04");
  });

  it("is empty when nothing was skipped with a reason", () => {
    expect(collectRecentSkips([makeEntry({ status: COMPLETED, date: "2026-01-10" })])).toEqual([]);
    expect(collectRecentSkips([])).toEqual([]);
  });
});

describe("collectRecentMisses", () => {
  it("collects missed key and supporting sessions with the athlete's decision, newest first", () => {
    const misses = collectRecentMisses([
      makeEntry({ status: MISSED, date: "2026-01-10", focus: "Threshold run", priority: "key", recovery: "let_go" }),
      makeEntry({ status: MISSED, date: "2026-01-12", focus: "Strength B", priority: "supporting" }),
      // Optional misses and rest days (no tier) are not coaching signal.
      makeEntry({ status: MISSED, date: "2026-01-13", focus: "Easy run", priority: "optional" }),
      makeEntry({ status: MISSED, date: "2026-01-14", focus: "Rest" }),
      // Folded: it moved and is planned again.
      makeEntry({ status: "planned", date: "2026-01-15", focus: "Long run", priority: "key", recovery: "folded" }),
    ]);

    expect(misses).toEqual([
      { date: "2026-01-12", focus: "Strength B", priority: "supporting", decision: "undecided", movable: false, mainWorkout: "Squats" },
      { date: "2026-01-10", focus: "Threshold run", priority: "key", decision: "let_go", movable: false, mainWorkout: "Squats" },
    ]);
  });

  it("says what each session was, how long ago, and whether the athlete can still move it", () => {
    const misses = collectRecentMisses(
      [
        makeEntry({
          status: MISSED,
          date: "2026-01-12",
          focus: "Threshold run",
          mainWorkout: "5x1 km @ 4:10/km, 90 s jog",
          priority: "key",
          recoverable: true,
        }),
        // Let go: settled, so no longer the athlete's to move.
        makeEntry({ status: MISSED, date: "2026-01-09", focus: "Long run", mainWorkout: "", priority: "key", recovery: "let_go" }),
      ],
      "2026-01-14",
    );

    expect(misses).toEqual([
      {
        date: "2026-01-12",
        focus: "Threshold run",
        priority: "key",
        decision: "undecided",
        movable: true,
        daysAgo: 2,
        mainWorkout: "5x1 km @ 4:10/km, 90 s jog",
      },
      { date: "2026-01-09", focus: "Long run", priority: "key", decision: "let_go", movable: false, daysAgo: 5 },
    ]);
  });

  it("leaves out a miss from more than two weeks before the athlete's today", () => {
    const entries = [
      makeEntry({ status: MISSED, date: "2026-01-01", focus: "Threshold run", priority: "key" }),
      makeEntry({ status: MISSED, date: "2025-12-31", focus: "Long run", priority: "key" }),
    ];

    // The window the plan adaptation follows a miss over: 14 days, inclusive.
    expect(collectRecentMisses(entries, "2026-01-15")?.map((miss) => miss.date)).toEqual(["2026-01-01"]);
    // No date to measure from: nothing is too old.
    expect(collectRecentMisses(entries)).toHaveLength(2);
  });
});
