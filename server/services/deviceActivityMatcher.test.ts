import { describe, expect, it } from "vitest";

import {
  classifyDeviceSport,
  classifyPrescription,
  couldBeSameSession,
  DEFAULT_MATCH_THRESHOLDS,
  type DeviceActivityInput,
  type MatchCandidate,
  type MatchDecision,
  MIN_MATCHABLE_MOVING_SEC,
  nameOverlap,
  parsePrescribedDistanceMeters,
  planDeviceActivityMatches,
  scoreCandidate,
  timeOfDayProximity,
} from "./deviceActivityMatcher";

const DATE = "2026-09-08";

/**
 * One activity decided on its own: a sync batch of one. The batch planner is
 * the only production decision path (S-testOnlyExports, REFACTORING_REVIEW
 * 2026-09-23 removed a single-activity twin that nothing called).
 */
function decideMatch(input: DeviceActivityInput, candidates: readonly MatchCandidate[]): MatchDecision {
  return planDeviceActivityMatches([input], new Map([[input.localDate, candidates]]))[0].decision;
}

function activity(overrides: Partial<DeviceActivityInput> = {}): DeviceActivityInput {
  return {
    externalId: "1",
    name: "Morning Run",
    sportType: "Run",
    localDate: DATE,
    localStartMinutes: 6 * 60 + 30,
    movingTimeSec: 45 * 60,
    distanceMeters: 8100,
    ...overrides,
  };
}

function candidate(overrides: Partial<MatchCandidate> = {}): MatchCandidate {
  return {
    kind: "plan_day",
    id: "pd-1",
    focus: "Easy Run",
    mainWorkout: "8 km easy, conversational pace",
    accessory: null,
    durationMin: 45,
    estimatedMin: null,
    distanceMeters: null,
    localStartMinutes: null,
    ...overrides,
  };
}

describe("classifyDeviceSport", () => {
  it("maps Strava sport types to coarse kinds", () => {
    expect(classifyDeviceSport("Run")).toBe("run");
    expect(classifyDeviceSport("TrailRun")).toBe("run");
    expect(classifyDeviceSport("Ride")).toBe("ride");
    expect(classifyDeviceSport("GravelRide")).toBe("ride");
    expect(classifyDeviceSport("Rowing")).toBe("row");
    expect(classifyDeviceSport("Swim")).toBe("swim");
    expect(classifyDeviceSport("Walk")).toBe("walk");
    expect(classifyDeviceSport("Hike")).toBe("walk");
    expect(classifyDeviceSport("WeightTraining")).toBe("strength");
    expect(classifyDeviceSport("Workout")).toBe("conditioning");
    expect(classifyDeviceSport("Crossfit")).toBe("conditioning");
    expect(classifyDeviceSport("HighIntensityIntervalTraining")).toBe("conditioning");
    expect(classifyDeviceSport("Golf")).toBe("other");
    expect(classifyDeviceSport(undefined)).toBe("other");
  });
});

describe("classifyPrescription", () => {
  it("reads the coach's focus label first", () => {
    expect(classifyPrescription("Long Run", "16 km progressive")).toBe("run");
    expect(classifyPrescription("Strength", "Back squat 5x5, RDL 3x8")).toBe("strength");
    expect(classifyPrescription("Hyrox Sim", "8 x 1 km run + all 8 stations")).toBe("conditioning");
    expect(classifyPrescription("Rest", "")).toBe("rest");
    expect(classifyPrescription("Rowing Intervals", "6 x 500 m")).toBe("row");
    expect(classifyPrescription("Bike", "60 min zone 2")).toBe("ride");
  });

  it("treats a sim prescribed with runs as conditioning, not a run", () => {
    expect(
      classifyPrescription("Session", "4 rounds: 1 km run, 50 wall balls, 100 m sled push"),
    ).toBe("conditioning");
  });

  it("does not read a between-sets rest instruction as a rest day", () => {
    expect(classifyPrescription("Lower Body", "Squat 4x6, rest 2 min between sets")).toBe(
      "strength",
    );
  });

  it("keeps active recovery out of rest", () => {
    expect(classifyPrescription("Active Recovery", "30 min easy walk")).toBe("walk");
  });

  it("falls back to unknown when nothing is recognisable", () => {
    expect(classifyPrescription("Session", "See coach notes")).toBe("unknown");
  });
});

describe("parsePrescribedDistanceMeters", () => {
  it("reads a single explicit distance", () => {
    expect(parsePrescribedDistanceMeters("8 km easy")).toBe(8000);
    expect(parsePrescribedDistanceMeters("Long run 10k")).toBe(10_000);
    expect(parsePrescribedDistanceMeters("5 miles steady")).toBeCloseTo(8046.72, 1);
    expect(parsePrescribedDistanceMeters("12.5km")).toBe(12_500);
  });

  it("refuses rep distances and multipliers", () => {
    expect(parsePrescribedDistanceMeters("6 x 800m")).toBeNull();
    expect(parsePrescribedDistanceMeters("8 x 1 km run + stations")).toBeNull();
    expect(parsePrescribedDistanceMeters("3 km warm-up then 5 km tempo")).toBeNull();
    expect(parsePrescribedDistanceMeters("Back squat 5x5")).toBeNull();
    expect(parsePrescribedDistanceMeters("")).toBeNull();
  });
});

describe("timeOfDayProximity", () => {
  it("is exact within an hour and fades to zero by six hours", () => {
    expect(timeOfDayProximity(390, 420)).toBe(1);
    expect(timeOfDayProximity(390, 450)).toBe(1);
    expect(timeOfDayProximity(390, 390 + 210)).toBeCloseTo(0.5, 5);
    expect(timeOfDayProximity(390, 390 + 360)).toBe(0);
  });
});

describe("nameOverlap", () => {
  it("scores shared meaningful tokens and ignores filler", () => {
    // "Morning" is filler and "8" / "km" are too short to count, so the
    // comparison is {run} against {easy, run}.
    expect(nameOverlap("Morning Run", "Easy Run 8 km")).toBeCloseTo(1 / 2, 5);
    expect(nameOverlap("Hyrox Sim", "Hyrox Sim full")).toBeCloseTo(2 / 3, 5);
    expect(nameOverlap("Morning", "Easy Run")).toBeNull();
  });
});

describe("scoreCandidate", () => {
  it("links a run to the day's run when distance and duration line up", () => {
    const { score, signals } = scoreCandidate(activity(), candidate());
    expect(signals.type).toBe(1);
    expect(signals.distance).toBeGreaterThan(0.95);
    expect(signals.duration).toBe(1);
    expect(score).toBeGreaterThanOrEqual(DEFAULT_MATCH_THRESHOLDS.autoLink);
  });

  it("judges on type alone when the plan day carries no duration or distance", () => {
    const sim = candidate({
      focus: "Hyrox Sim",
      mainWorkout: "Full sim, race pace",
      durationMin: null,
    });
    const { score, signals } = scoreCandidate(
      activity({ sportType: "Workout", name: "Sim", distanceMeters: 0, movingTimeSec: 62 * 60 }),
      sim,
    );
    expect(signals.duration).toBeUndefined();
    expect(signals.distance).toBeUndefined();
    expect(score).toBeGreaterThanOrEqual(DEFAULT_MATCH_THRESHOLDS.autoLink);
  });

  it("damps an incompatible sport so numbers cannot rescue it", () => {
    const strength = candidate({
      focus: "Strength",
      mainWorkout: "Squat 5x5, bench 5x5",
      durationMin: 60,
    });
    const ride = activity({
      sportType: "Ride",
      name: "Lunch Ride",
      movingTimeSec: 60 * 60,
      distanceMeters: 30_000,
      localStartMinutes: 12 * 60,
    });
    const { score } = scoreCandidate(ride, strength);
    expect(score).toBeLessThan(DEFAULT_MATCH_THRESHOLDS.suggest);
  });

  it("never scores a rest day", () => {
    const rest = candidate({ focus: "Rest", mainWorkout: "Full rest", durationMin: null });
    expect(
      scoreCandidate(
        activity({ sportType: "Walk", movingTimeSec: 40 * 60, distanceMeters: 3000 }),
        rest,
      ).score,
    ).toBe(0);
  });

  it("drops to the suggestion band when the duration is far off", () => {
    const { score } = scoreCandidate(
      activity({ movingTimeSec: 90 * 60, distanceMeters: 0, name: "Run" }),
      candidate({ mainWorkout: "Easy run, 45 min", durationMin: 45 }),
    );
    expect(score).toBeLessThan(DEFAULT_MATCH_THRESHOLDS.autoLink);
    expect(score).toBeGreaterThanOrEqual(DEFAULT_MATCH_THRESHOLDS.suggest);
  });

  describe("C29 (CODEBASE_ANALYSIS_2026-10-03): a sport the day did not prescribe never auto-links", () => {
    const simDay = candidate({
      focus: "Hyrox Sim",
      mainWorkout: "Full sim: 8 x 1 km run + 50 wall balls, sled push",
      durationMin: 60,
      localStartMinutes: 18 * 60,
    });
    const atSimTime = { movingTimeSec: 60 * 60, distanceMeters: 0, localStartMinutes: 18 * 60 };

    it.each(["Yoga", "Soccer", "Golf"])(
      "keeps a %s session that matches duration and time in the suggestion band",
      (sportType) => {
        const { score, signals } = scoreCandidate(
          activity({ ...atSimTime, sportType, name: "Evening class" }),
          simDay,
        );
        // The signals are as strong as they get; only the sport disagrees.
        expect(signals.duration).toBe(1);
        expect(signals.timeOfDay).toBe(1);
        expect(score).toBeLessThan(DEFAULT_MATCH_THRESHOLDS.autoLink);
        expect(score).toBeGreaterThanOrEqual(DEFAULT_MATCH_THRESHOLDS.suggest);
        expect(decideMatch(activity({ ...atSimTime, sportType }), [simDay]).outcome).toBe(
          "suggest",
        );
      },
    );

    it("suggests rather than links a mismatched sport on a known prescription", () => {
      // A Strava "Workout" is conditioning, which a run day only half fits.
      const runDay = candidate({
        mainWorkout: "Easy run, conversational",
        durationMin: 45,
        localStartMinutes: 6 * 60 + 30,
      });
      const workout = activity({ sportType: "Workout", name: "Session", distanceMeters: 0 });
      expect(decideMatch(workout, [runDay]).outcome).toBe("suggest");
    });

    it("still links a sim recorded as a Run, the loosest compatible pairing", () => {
      const run = activity({ ...atSimTime, sportType: "Run", name: "Evening Run" });
      expect(decideMatch(run, [simDay])).toMatchObject({
        outcome: "link",
        candidate: { id: simDay.id },
      });
    });

    it("lets an unclassified sport claim nothing in a batch either", () => {
      const planned = planDeviceActivityMatches(
        [activity({ ...atSimTime, sportType: "Yoga", name: "Flow" })],
        new Map([[DATE, [simDay]]]),
      );
      expect(planned[0].decision).toMatchObject({
        outcome: "suggest",
        candidate: { id: simDay.id },
      });
    });
  });

  it("uses a manually entered log distance when present", () => {
    const log = candidate({
      kind: "workout_log",
      id: "log-1",
      mainWorkout: "Tempo",
      distanceMeters: 8000,
      durationMin: 46,
    });
    expect(scoreCandidate(activity(), log).signals.distance).toBeGreaterThan(0.95);
  });
});

describe("planDeviceActivityMatches for a single activity", () => {
  it("prefers the compatible candidate on a two-session day", () => {
    const run = candidate({ id: "run-day" });
    const strength = candidate({
      id: "strength-day",
      focus: "Strength",
      mainWorkout: "Deadlift 5x3",
      durationMin: 45,
    });
    const decision = decideMatch(activity(), [strength, run]);
    expect(decision.outcome).toBe("link");
    if (decision.outcome === "link") expect(decision.candidate.id).toBe("run-day");
  });

  it("ignores watch mis-taps shorter than the floor", () => {
    expect(
      decideMatch(activity({ movingTimeSec: MIN_MATCHABLE_MOVING_SEC - 1 }), [candidate()]).outcome,
    ).toBe("none");
  });

  it("returns none with no candidates", () => {
    expect(decideMatch(activity(), [])).toEqual({ outcome: "none", score: null });
  });
});

/**
 * Plan days seldom carry a duration of the athlete's, so the score is the sport
 * alone: 1.00 for any run on a run day. The first jog to sync completed the day.
 */
describe("a recording too short to be the session", () => {
  const intervals = candidate({
    focus: "Intervals",
    mainWorkout: "6 x 800m @ 5k pace, 90s jog",
    durationMin: null,
    estimatedMin: 37,
  });
  const warmUp = activity({
    externalId: "warm",
    name: "Warm-up",
    movingTimeSec: 10 * 60,
    distanceMeters: 1600,
  });
  const session = activity({
    externalId: "session",
    name: "Intervals",
    movingTimeSec: 45 * 60,
    distanceMeters: 9000,
    localStartMinutes: 6 * 60 + 45,
  });

  it.each([
    ["warm-up first", [warmUp, session]],
    ["session first", [session, warmUp]],
  ])("completes the day with the session, not the warm-up (%s)", (_order, activities) => {
    const planned = planDeviceActivityMatches(activities, new Map([[DATE, [intervals]]]));
    const byId = new Map(planned.map((p) => [p.activity.externalId, p.decision]));
    expect(byId.get("session")).toMatchObject({ outcome: "link", candidate: { id: "pd-1" } });
    expect(byId.get("warm")?.outcome).toBe("none");
  });

  it("only suggests the warm-up when it syncs on its own", () => {
    expect(decideMatch(warmUp, [intervals]).outcome).toBe("suggest");
  });

  it("holds a short recording to 20 minutes when nothing says how long the day is", () => {
    const untimed = { ...intervals, estimatedMin: null };
    expect(decideMatch(warmUp, [untimed]).outcome).toBe("suggest");
    expect(decideMatch({ ...warmUp, movingTimeSec: 20 * 60 }, [untimed]).outcome).toBe("link");
  });

  it("only suggests a commute on a long ride day", () => {
    const ride = candidate({
      focus: "Bike",
      mainWorkout: "Z2 ride 90 min",
      durationMin: null,
      estimatedMin: 90,
    });
    const rideOf = (min: number) =>
      activity({ sportType: "Ride", name: "Ride", distanceMeters: 5000, movingTimeSec: min * 60 });
    expect(decideMatch(rideOf(15), [ride]).outcome).toBe("suggest");
    expect(decideMatch(rideOf(85), [ride]).outcome).toBe("link");
  });

  it("does not take a warm-up for the tempo run whose only written distance it matches", () => {
    const tempo = candidate({
      focus: "Tempo Run",
      mainWorkout: "2 km easy, then 20 min at threshold",
      durationMin: null,
      estimatedMin: 31,
    });
    const jog = activity({ movingTimeSec: 11 * 60, distanceMeters: 2000 });
    expect(scoreCandidate(jog, tempo).signals.distance).toBe(1);
    expect(decideMatch(jog, [tempo]).outcome).toBe("suggest");
  });

  it("still links a short session that is as short as planned", () => {
    const shakeout = candidate({ mainWorkout: "3 km shakeout", durationMin: null });
    const jog = activity({ movingTimeSec: 17 * 60, distanceMeters: 3000 });
    expect(decideMatch(jog, [shakeout]).outcome).toBe("link");
    expect(decideMatch(jog, [{ ...shakeout, estimatedMin: 17 }]).outcome).toBe("link");
  });

  it("holds a recording to half of the day's own duration, however well the rest fits", () => {
    const planned = { ...intervals, durationMin: 37, localStartMinutes: 6 * 60 + 45 };
    const recorded = (min: number) => ({
      ...session,
      name: `${planned.focus} ${planned.mainWorkout}`,
      movingTimeSec: min * 60,
      distanceMeters: min * 180,
    });
    expect(decideMatch(recorded(16), [planned]).outcome).toBe("suggest");
    expect(decideMatch(recorded(19), [planned]).outcome).toBe("link");
  });

  it("holds a recording to half of a logged distance too", () => {
    const logged = candidate({
      kind: "workout_log",
      focus: "Threshold",
      mainWorkout: "",
      durationMin: null,
      distanceMeters: 12_000,
      localStartMinutes: 6 * 60 + 30,
    });
    const recorded = (distanceMeters: number) =>
      activity({ name: "Threshold", movingTimeSec: distanceMeters / 3, distanceMeters });
    expect(decideMatch(recorded(4000), [logged]).outcome).toBe("suggest");
    expect(decideMatch(recorded(11_000), [logged]).outcome).toBe("link");
    // The whole distance was covered, so the duration typed beside it is off.
    const mistyped = { ...logged, durationMin: 150 };
    expect(decideMatch(recorded(12_000), [mistyped]).outcome).toBe("link");
  });

  it("holds nothing against a recording longer than the estimate", () => {
    expect(decideMatch({ ...session, movingTimeSec: 75 * 60 }, [intervals]).outcome).toBe("link");
  });

  it("gives the day to the longer of two recordings that score the same", () => {
    const easy = candidate({ mainWorkout: "Easy running", durationMin: null });
    const short = activity({ externalId: "short", movingTimeSec: 22 * 60 });
    const long = activity({ externalId: "long", movingTimeSec: 50 * 60 });
    const planned = planDeviceActivityMatches([short, long], new Map([[DATE, [easy]]]));
    expect(planned.map((p) => p.decision.outcome)).toEqual(["none", "link"]);
  });
});

it("counts a shared name for a candidate, never against it", () => {
  const day = candidate({
    focus: "Intervals",
    mainWorkout: "6 x 800m at 5k pace, 90s jog between reps",
    durationMin: 60,
  });
  const run = activity({ name: "Lunch Run" });
  const named = scoreCandidate({ ...run, name: "Intervals" }, day);
  const unnamed = scoreCandidate(run, day);
  expect(named.signals.name).toBeGreaterThan(0);
  expect(unnamed.signals.name).toBeUndefined();
  expect(named.score).toBeGreaterThan(unnamed.score);
  // A perfect match stays one: the bonus used to pull it down to 0.91.
  const alone = { ...day, durationMin: null };
  expect(scoreCandidate({ ...run, name: "Intervals" }, alone).score).toBe(1);
});

describe("couldBeSameSession", () => {
  const day = (focus: string, mainWorkout = "") => ({
    planDayId: "pd-1",
    focus,
    mainWorkout,
    accessory: null,
  });
  const recording = (focus: string, suggestedPlanDayId: string | null = null) => ({
    source: "strava",
    focus,
    mainWorkout: "Lunch session",
    accessory: null,
    deviceActivity: null,
    suggestedPlanDayId,
  });
  const written = (focus: string, mainWorkout = "") => ({
    ...recording(focus),
    source: "manual",
    mainWorkout,
  });

  it.each([
    ["a run", recording("Run"), day("Strength", "5x5 squat, farmers carry")],
    ["a ride", recording("Ride"), day("Tempo run", "8 km")],
    ["lifting", recording("WeightTraining"), day("Easy Run")],
    ["a run the athlete typed in", written("Easy run", "5 km"), day("Strength", "5x5 squat")],
  ])("tells %s from a session of another kind", (_name, log, planned) => {
    expect(couldBeSameSession(log, planned)).toBe(false);
  });

  it.each([
    ["the same sport", recording("Run"), day("Intervals", "6 x 800 m")],
    ["a sim recorded as a run", recording("Run"), day("Hyrox Sim", "8 x 1 km + stations")],
    ["a sport nobody classified", recording("Yoga"), day("Strength")],
    ["a day that does not say", recording("Run"), day("Week 3", "As discussed")],
    ["a link already suggested", recording("Ride", "pd-1"), day("Easy Run")],
    ["a run that is part of the day", recording("Run"), day("Strength", "5x5, then 15 min run")],
    ["a log of both", written("Strength and easy run"), day("Strength", "5x5 squat")],
  ])("leaves it open for %s", (_name, log, planned) => {
    expect(couldBeSameSession(log, planned)).toBe(true);
  });
});

describe("planDeviceActivityMatches", () => {
  it("assigns one activity per row and lets the better fit win", () => {
    const tempo = candidate({
      id: "tempo",
      focus: "Tempo Run",
      mainWorkout: "45 min tempo",
      durationMin: 45,
    });
    const warmUp = activity({
      externalId: "warm",
      name: "Warm up",
      movingTimeSec: 12 * 60,
      distanceMeters: 2000,
      localStartMinutes: 17 * 60,
    });
    const main = activity({
      externalId: "main",
      name: "Tempo",
      movingTimeSec: 46 * 60,
      distanceMeters: 10_000,
      localStartMinutes: 17 * 60 + 15,
    });

    const planned = planDeviceActivityMatches([warmUp, main], new Map([[DATE, [tempo]]]));
    const byId = new Map(planned.map((p) => [p.activity.externalId, p.decision]));

    expect(byId.get("main")?.outcome).toBe("link");
    // The tempo row is taken; the warm-up is not offered it as a suggestion either.
    expect(byId.get("warm")?.outcome).toBe("none");
  });

  it("keeps activities on different days apart", () => {
    const monday = candidate({ id: "mon" });
    const tuesday = candidate({ id: "tue" });
    const planned = planDeviceActivityMatches(
      [
        activity({ externalId: "a", localDate: "2026-09-07" }),
        activity({ externalId: "b", localDate: "2026-09-08" }),
      ],
      new Map([
        ["2026-09-07", [monday]],
        ["2026-09-08", [tuesday]],
      ]),
    );
    expect(planned[0].decision).toMatchObject({ outcome: "link", candidate: { id: "mon" } });
    expect(planned[1].decision).toMatchObject({ outcome: "link", candidate: { id: "tue" } });
  });

  it("records a suggestion without claiming the row", () => {
    const easy = candidate({ id: "easy", mainWorkout: "Easy run 45 min", durationMin: 45 });
    const planned = planDeviceActivityMatches(
      [activity({ externalId: "long", movingTimeSec: 90 * 60, distanceMeters: 0, name: "Run" })],
      new Map([[DATE, [easy]]]),
    );
    expect(planned[0].decision).toMatchObject({ outcome: "suggest", candidate: { id: "easy" } });
  });
});
