import type { TimelineEntry } from "@shared/schema";
import { afterEach,beforeEach, describe, expect, it, vi } from "vitest";

import { calculateStats } from "./statsUtils";

// Set a fixed date for testing: May 15, 2024 is a Wednesday.
// Weeks are Monday-start (matching the server), so the start of the week is
// Monday May 13, 2024 and the end of the week is Sunday May 19, 2024.
const MOCK_TODAY = new Date("2024-05-15T12:00:00Z");

function calculateStatsFor(timeline: Partial<TimelineEntry>[]) {
  return calculateStats(timeline as TimelineEntry[]);
}

describe("calculateStats", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(MOCK_TODAY);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should return zeros for an empty timeline", () => {
    const stats = calculateStats([]);
    expect(stats).toEqual({
      workoutsThisWeek: 0,
      completedThisWeek: 0,
      plannedUpcoming: 0,
      // Null, not 0: a fresh athlete has no completion rate, and 0% reads as
      // total failure rather than "nothing has come due yet" (audit M5).
      completionRate: null,
    });
  });

  describe("weekly stats (workoutsThisWeek, completedThisWeek)", () => {
    it("should count entries within the current week correctly", () => {
      const timeline: Partial<TimelineEntry>[] = [
        // Out of week (before Monday May 13)
        { date: "2024-05-11", status: "completed" }, // Saturday, prev week
        { date: "2024-05-12", status: "completed" }, // Sunday, prev week
        // In week (Mon May 13 – Sun May 19)
        { date: "2024-05-14", status: "planned" },   // Tuesday
        { date: "2024-05-16", status: "missed" },    // Thursday
        { date: "2024-05-18", status: "completed" }, // Saturday
        { date: "2024-05-19", status: "planned" },   // Sunday, end of week
      ];

      const stats = calculateStatsFor(timeline);

      expect(stats.workoutsThisWeek).toBe(4); // 14th, 16th, 18th, 19th
      expect(stats.completedThisWeek).toBe(1); // 18th
    });
  });

  it("counts no rest day of the plan, in any of the four numbers", () => {
    const rest = { type: "planned" as const, focus: "Rest", mainWorkout: "Complete rest or light walk" };
    const timeline: Partial<TimelineEntry>[] = [
      { date: "2024-05-13", status: "completed" },
      { date: "2024-05-14", status: "missed", ...rest }, // nobody ticks one off
      { date: "2024-05-16", status: "planned" },
      { date: "2024-05-17", status: "planned", ...rest },
    ];

    expect(calculateStatsFor(timeline)).toEqual({
      workoutsThisWeek: 2,
      completedThisWeek: 1,
      plannedUpcoming: 1,
      completionRate: 100,
    });
  });

  it("counts a session the athlete logged and called recovery", () => {
    const stats = calculateStatsFor([
      { date: "2024-05-14", type: "logged", status: "completed", focus: "Recovery", mainWorkout: "30 min easy spin" },
    ]);

    expect(stats.completedThisWeek).toBe(1);
  });

  describe("planned upcoming (plannedUpcoming)", () => {
    it("should count planned entries from today onwards", () => {
      const timeline: Partial<TimelineEntry>[] = [
        // Past
        { date: "2024-05-14", status: "planned" },
        // Today
        { date: "2024-05-15", status: "planned" }, // Counted
        { date: "2024-05-15", status: "completed" }, // Not planned
        // Future
        { date: "2024-05-16", status: "planned" }, // Counted
        { date: "2024-05-20", status: "planned" }, // Counted
      ];

      const stats = calculateStatsFor(timeline);

      expect(stats.plannedUpcoming).toBe(3); // 15th, 16th, 20th
    });
  });

  it("counts no walk beside the plan, and still counts one the plan asked for", () => {
    const walk = {
      date: "2024-05-14",
      type: "logged" as const,
      status: "completed" as const,
      countsAsTraining: false,
    };

    expect(calculateStatsFor([walk, walk])).toMatchObject({
      workoutsThisWeek: 0,
      completedThisWeek: 0,
      completionRate: null,
    });
    expect(calculateStatsFor([walk, { ...walk, priority: "optional" }])).toMatchObject({
      workoutsThisWeek: 1,
      completedThisWeek: 1,
      completionRate: 100,
    });
  });

  describe("completion rate (completionRate)", () => {
    it("scores only days that have finished, excluding today", () => {
      const timeline: Partial<TimelineEntry>[] = [
        // Past
        { date: "2024-05-13", status: "completed" },
        { date: "2024-05-14", status: "missed" },
        // Today
        { date: "2024-05-15", status: "completed" },
        // Future (ignored)
        { date: "2024-05-16", status: "completed" },
        { date: "2024-05-17", status: "planned" },
      ];

      const stats = calculateStatsFor(timeline);

      // INVERTED (audit M5). This asserted 67% — 2 of 3 counting TODAY. The
      // window was `<= today`, so a session the athlete still had all evening
      // to do was already scored against them and opening the app in the
      // morning dropped their rate. Today is now excluded symmetrically: the
      // day is not scored at all until it is over, so this is 1 of 2 elapsed
      // days = 50%. Counting today's completion but not today's shortfall
      // would inflate the numerator against a denominator that ignored it.
      expect(stats.completionRate).toBe(50);
    });

    it("returns null when nothing has come due yet", () => {
      const timeline: Partial<TimelineEntry>[] = [
        { date: "2024-05-16", status: "completed" }, // Future
      ];

      const stats = calculateStatsFor(timeline);

      expect(stats.completionRate).toBeNull();
    });

    it("does not count a declared absence as a failure", () => {
      const timeline: Partial<TimelineEntry>[] = [
        { date: "2024-05-13", status: "completed" },
        // Injured; the timeline already refuses to show these as missed.
        { date: "2024-05-14", status: "planned", excused: true },
        { date: "2024-05-14", status: "missed", excused: true },
      ];

      const stats = calculateStatsFor(timeline);

      // 1 of 1 elapsed, unexcused day. Counting the absence would report 33%.
      expect(stats.completionRate).toBe(100);
    });

    it("does not count a missed session the athlete let go as a failure", () => {
      const timeline: Partial<TimelineEntry>[] = [
        { date: "2024-05-13", status: "completed" },
        { date: "2024-05-14", status: "missed", recovery: "let_go" },
        { date: "2024-05-14", status: "missed" },
      ];

      const stats = calculateStatsFor(timeline);

      // 1 of 2: the real miss counts, the let-go does not.
      expect(stats.completionRate).toBe(50);
    });

    it("scores the plan's sessions, not the workouts done beside it", () => {
      const missed: Partial<TimelineEntry>[] = [
        { date: "2024-05-13", type: "planned", status: "missed", priority: "key" },
        { date: "2024-05-14", type: "planned", status: "missed", priority: "optional" },
      ];
      const extra: Partial<TimelineEntry>[] = [
        { date: "2024-05-13", type: "logged", status: "completed" },
        { date: "2024-05-14", type: "logged", status: "completed" },
      ];
      const done: Partial<TimelineEntry> = {
        date: "2024-05-10",
        type: "logged",
        status: "completed",
        priority: "supporting",
      };

      expect(calculateStatsFor([...missed, ...extra])).toMatchObject({
        completedThisWeek: 2,
        completionRate: 0, // was 50%
      });
      expect(calculateStatsFor([...missed, ...extra, done]).completionRate).toBe(33);
      // Training without a plan has no rate; it read as 100%.
      expect(calculateStatsFor(extra).completionRate).toBeNull();
    });

    // CL59 (CODEBASE_ANALYSIS_2026-10-03): the rate scored every loaded past
    // day, so each "Load older workouts" page moved it. It now scores the
    // last 4 weeks (Apr 17 – May 14 here), which the first page holds.
    it("scores only the last 4 weeks, so loading older pages leaves it alone", () => {
      const firstPage: Partial<TimelineEntry>[] = [
        { date: "2024-05-14", status: "completed" },
        { date: "2024-05-01", status: "missed" },
        { date: "2024-04-17", status: "completed" }, // first day of the window
      ];
      const olderPage: Partial<TimelineEntry>[] = [
        { date: "2024-04-16", status: "missed" }, // the day before the window
        { date: "2024-03-02", status: "missed" },
        { date: "2023-11-20", status: "missed" },
      ];

      expect(calculateStatsFor(firstPage).completionRate).toBe(67);
      expect(calculateStatsFor([...firstPage, ...olderPage]).completionRate).toBe(67);
    });

    it("returns null when nothing came due in the last 4 weeks", () => {
      const timeline: Partial<TimelineEntry>[] = [
        { date: "2024-04-16", status: "completed" },
        { date: "2024-05-20", status: "planned" },
      ];

      expect(calculateStatsFor(timeline).completionRate).toBeNull();
    });
  });

});
