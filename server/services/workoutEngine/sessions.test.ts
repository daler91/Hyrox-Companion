import { describe, expect, it } from "vitest";

import type { RunPaceZones } from "./running";
import {
  describePaceZones,
  describeSession,
  fitSessionsToVolume,
  type SessionContext,
} from "./sessions";
import type { SkeletonSession } from "./weekSkeleton";

const ZONES: RunPaceZones = {
  vdot: 50,
  basis: { date: "2026-09-06", meters: 5000, seconds: 1200 },
  easy: { fast: 306, slow: 338 },
  steady: 271,
  threshold: 255,
  interval: 235,
  repetition: 220,
};

function session(kind: SkeletonSession["kind"], day = "Tuesday"): SkeletonSession {
  return { day: day as SkeletonSession["day"], kind, label: kind, lifts: [], runFinisher: false, priority: "key" };
}

function ctx(overrides: Partial<SessionContext> = {}): SessionContext {
  return {
    lens: "running",
    phase: "build",
    deload: false,
    paces: ZONES,
    volume: { week: 5, phase: "build", deload: false, weeklyKm: 40, longRunKm: 14 },
    distanceUnit: "km",
    weekSessions: [
      session("threshold_run", "Tuesday"),
      session("easy_run", "Wednesday"),
      session("easy_run", "Friday"),
      session("long_run", "Sunday"),
    ],
    ...overrides,
  };
}

describe("describePaceZones", () => {
  it("lists every zone in the athlete's unit, fast end of the easy range first", () => {
    expect(describePaceZones(ZONES, "km")).toBe(
      "easy 5:06-5:38/km · steady 4:31/km · threshold 4:15/km · intervals 3:55/km · reps 3:40/km",
    );
    expect(describePaceZones(ZONES, "miles")).toContain("threshold 6:50/mi");
  });
});

describe("describeSession", () => {
  it("writes a threshold run at the athlete's threshold pace", () => {
    expect(describeSession("threshold_run", ctx())).toBe(
      "15 min easy, 3 x 10 min @ 4:15/km with 2 min jog, 10 min easy (~10 km)",
    );
  });

  it("falls back to effort when there are no paces", () => {
    expect(describeSession("threshold_run", ctx({ paces: null }))).toContain(
      "@ threshold effort (RPE 7-8, comfortably hard)",
    );
    expect(describeSession("easy_run", ctx({ paces: null }))).toContain("conversational");
  });

  it("halves a quality session's reps in a deload week", () => {
    expect(describeSession("threshold_run", ctx({ deload: true }))).toContain("2 x 10 min");
  });

  it("splits what the long run and quality work leave between the easy runs", () => {
    // 40 km - 14 km long - ~10 km threshold = ~16 km over two easy runs.
    expect(describeSession("easy_run", ctx())).toBe("8 km easy @ 5:06-5:38/km");
  });

  it("gives the long run its week's distance and a steady finish in a running peak", () => {
    expect(describeSession("long_run", ctx())).toBe("14 km easy @ 5:06-5:38/km");
    expect(describeSession("long_run", ctx({ phase: "peak" }))).toContain("last 15 min @ 4:31/km");
  });

  it("rehearses the race in HYROX intervals and simulations", () => {
    const hyrox = ctx({ lens: "hyrox", phase: "peak" });
    expect(describeSession("interval_run", hyrox)).toContain("8 x 1000 m @ 4:31/km");
    expect(describeSession("simulation", hyrox)).toMatch(/^half simulation/);
    expect(describeSession("simulation", { ...hyrox, fullSimulation: true })).toMatch(
      /^FULL race simulation/,
    );
  });

  describe("in a week too small for the full-size quality runs", () => {
    const FIVE_DAYS = [
      session("threshold_run", "Tuesday"),
      session("interval_run", "Thursday"),
      session("easy_run", "Friday"),
      session("long_run", "Sunday"),
    ];
    const small = (weeklyKm: number, longRunKm: number, weekSessions = FIVE_DAYS) =>
      ctx({
        volume: { week: 5, phase: "build", deload: false, weeklyKm, longRunKm },
        weekSessions,
      });

    it("takes reps off first, then shortens the warm-up", () => {
      // Full size is 10 + 8 km beside a 9 km long run and 3 easy ones.
      expect(describeSession("threshold_run", small(30, 9))).toContain("3 x 10 min");
      const cut = small(27, 9);
      expect(describeSession("threshold_run", cut)).toBe(
        "15 min easy, 2 x 10 min @ 4:15/km with 2 min jog, 10 min easy (~7.5 km)",
      );
      expect(describeSession("threshold_run", small(20, 7))).toContain("10 min easy, 2 x 10 min");
      expect(fitSessionsToVolume(cut)).toEqual(FIVE_DAYS);
    });

    it("takes the intervals off the athlete's feet, on their day, when even that is too much", () => {
      const sessions = fitSessionsToVolume(small(15, 5));
      expect(sessions.map((s) => [s.day, s.kind])).toEqual([
        ["Tuesday", "threshold_run"],
        ["Thursday", "easy_cardio"],
        ["Friday", "easy_run"],
        ["Sunday", "long_run"],
      ]);
      expect(sessions[1]).toMatchObject({ label: "Easy aerobic", priority: "optional" });
      expect(describeSession("easy_cardio", small(15, 5, [...sessions]))).toContain("not a run");
    });

    it("counts the running inside HYROX station work and simulations", () => {
      const week = [session("threshold_run", "Tuesday"), session("easy_run", "Friday")];
      const hyrox = (weekSessions: SkeletonSession[], overrides: Partial<SessionContext> = {}) =>
        ctx({
          lens: "hyrox",
          phase: "peak",
          volume: { week: 9, phase: "peak", deload: false, weeklyKm: 30, longRunKm: 10 },
          weekSessions,
          ...overrides,
        });
      const easyKm = (context: SessionContext) =>
        Number.parseFloat(describeSession("easy_run", context) ?? "");
      const alone = easyKm(hyrox(week));
      const withStations = [...week, session("stations", "Thursday")];
      const withBoth = [...withStations, session("simulation", "Sunday")];

      // 4 x 1 km before the stations, 4 more in the half simulation, 8 in the full.
      expect(alone - easyKm(hyrox(withStations))).toBe(4);
      expect(alone - easyKm(hyrox(withBoth))).toBe(8);
      expect(alone - easyKm(hyrox(withBoth, { fullSimulation: true }))).toBe(12);
      // A deload halves the work between the stations, and so its running.
      const deload = { deload: true };
      expect(easyKm(hyrox(week, deload)) - easyKm(hyrox(withStations, deload))).toBe(2);
    });

    it("drops the easy run after the lifting when the week has no room for it", () => {
      const lifting = { ...session("strength", "Monday"), runFinisher: true };
      const week = [lifting, session("threshold_run", "Wednesday"), session("stations", "Friday")];
      const finishers = (weeklyKm: number) =>
        fitSessionsToVolume(small(weeklyKm, 0, week)).filter((s) => s.runFinisher).length;
      expect(finishers(20)).toBe(1);
      expect(finishers(10)).toBe(0);
      expect(fitSessionsToVolume(small(10, 0, week)).map((s) => s.kind)).toEqual([
        "strength",
        "threshold_run",
        "stations",
      ]);
    });

    it("leaves the week alone when the goal has no weekly running volume", () => {
      expect(fitSessionsToVolume(ctx({ volume: null, weekSessions: FIVE_DAYS }))).toBe(FIVE_DAYS);
      expect(describeSession("easy_cardio", ctx({ volume: null }))).toContain("or easy run");
    });
  });

  it("leaves strength sessions to the lift targets", () => {
    expect(describeSession("strength", ctx())).toBeNull();
  });
});
