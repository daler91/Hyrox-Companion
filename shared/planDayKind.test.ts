import { describe, expect, it } from "vitest";

import { isRestDayEntry, isRestLikePlanDay, isUnplannedLog } from "./planDayKind";

describe("isRestLikePlanDay", () => {
  it.each([
    ["Rest", "Complete rest or light walk"],
    ["rest day", ""],
    ["Active recovery", "Easy walk"],
    ["Off", ""],
    ["Threshold intervals", "Complete rest."],
    ["  RECOVERY  ", "anything"],
  ])("treats focus %j / workout %j as a rest day", (focus, mainWorkout) => {
    expect(isRestLikePlanDay(focus, mainWorkout)).toBe(true);
  });

  it.each([
    ["Recovery run", "40 min easy Z2"],
    ["Rest-pause sets", "5x5 back squat"],
    ["Threshold intervals", "6x800m"],
    ["Long run", "Rest 2 min between reps"],
    ["", ""],
  ])("keeps focus %j / workout %j as a session", (focus, mainWorkout) => {
    expect(isRestLikePlanDay(focus, mainWorkout)).toBe(false);
  });

  it("strips a trailing run of stops, and only those", () => {
    expect(isRestLikePlanDay("Rest!!", "")).toBe(true);
    expect(isRestLikePlanDay("Complete rest.!.", "")).toBe(true);
    expect(isRestLikePlanDay("rest!?", "")).toBe(false); // a `?` is not a stop
    expect(isRestLikePlanDay("...", "")).toBe(false); // stripping cannot invent a match
  });
});

describe("isUnplannedLog", () => {
  it("is a logged workout without a plan session's tier", () => {
    expect(isUnplannedLog({ type: "logged" })).toBe(true);
    expect(isUnplannedLog({ type: "logged", priority: "optional" })).toBe(false);
  });

  it("is never a session still on the plan", () => {
    expect(isUnplannedLog({ type: "planned", priority: "key" })).toBe(false);
    expect(isUnplannedLog({ type: "planned" })).toBe(false);
  });
});

describe("isRestDayEntry", () => {
  it("is a planned entry the plan words as rest", () => {
    expect(isRestDayEntry({ type: "planned", focus: "Rest", mainWorkout: "Complete rest" })).toBe(true);
    expect(isRestDayEntry({ type: "planned", focus: "Recovery run", mainWorkout: "40 min easy" })).toBe(false);
  });

  it("is never a workout the athlete logged, whatever it is called", () => {
    expect(isRestDayEntry({ type: "logged", focus: "Recovery", mainWorkout: "30 min easy spin" })).toBe(false);
  });

  it("reads an entry with no text as a session", () => {
    expect(isRestDayEntry({ type: "planned", focus: null })).toBe(false);
  });
});
