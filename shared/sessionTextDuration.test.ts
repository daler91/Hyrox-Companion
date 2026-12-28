import { describe, expect, it } from "vitest";

import { readWrittenMinutes, readWrittenSessionMinutes } from "./sessionTextDuration";

describe("readWrittenMinutes", () => {
  it.each([
    ["40 min easy", 40],
    ["40min tempo", 40],
    ["Easy Z2 run 40min", 40],
    ["Easy 45 minute run", 45],
    ["Easy run, 45 min", 45],
    ["90 min easy", 90],
    ["20' easy", 20],
    ["45-60 min steady", 53],
    ["45 to 60 minutes easy", 53],
    ["45–60 min steady", 53],
    ["Long run 1h", 60],
    ["1.5 hours easy", 90],
    ["Long run 1h30", 90],
    ["1 h 15 min easy", 75],
    ["1 hour 15 minutes easy ride", 75],
    ["1-1.5 h easy ride", 75],
    ["Tempo 4x5min", 20],
    ["Long run 1:45:00", 105],
    ["Steady 45:00", 45],
  ])("reads %j as %i min", (text, minutes) => {
    expect(readWrittenMinutes(text)).toBe(minutes);
  });

  it("totals the steps, repeats included, and ignores paces", () => {
    // 15 + 3 × (8 + 2) + 10.
    expect(readWrittenMinutes("15 min easy, 3 x 8 min @ 5:04/km with 2 min jog, 10 min easy")).toBe(55);
    // The comma ends the repeat: the 90 s is counted once.
    expect(readWrittenMinutes("Warm up 10 min\n4×5 min @ threshold, 90s easy\nCool down 10 min")).toBe(42);
    expect(readWrittenMinutes("2 x 20 min at 4:30 per km then 10 min easy")).toBe(50);
    expect(readWrittenMinutes("40 min easy + 6 x 20s strides")).toBe(42);
  });

  // "60 min zone 2 including 4 x 20s strides" was read as 241 minutes.
  it.each([
    ["60 min zone 2 including 4 x 20s strides", 61],
    ["60 min easy with 6 x 20 sec strides", 62],
    // Written tight, as most people type it, the repeats still belong to the strides.
    ["60 min zone 2 including 4x20s strides", 61],
    ["3 x 8 min @ threshold with 4 x 30s strides", 26],
    ["3 x 8 min with 2 min jog", 30],
  ])("repeats only the reps, not the run they are part of: %j is %i min", (text, minutes) => {
    expect(readWrittenMinutes(text)).toBe(minutes);
  });

  it("ignores targets that are not lengths: zones, RPE, heart rate, loads, race paces", () => {
    expect(readWrittenMinutes("50 min Z2, RPE 4, under 145 bpm")).toBe(50);
    expect(readWrittenMinutes("3 x 10 min @ 10k pace, 2 min jog")).toBe(32);
    expect(readWrittenMinutes("Week 3: 40 min easy at 70%")).toBe(40);
  });

  // C51 (CODEBASE_ANALYSIS_2026-10-03): "400s" is track slang for 400 m reps,
  // and a clock pace with no "/km" is still a pace, not a length.
  it.each([
    ["8 x 400s with 90s rest", null],
    ["8x400s with 90s rest", null],
    ["8×400s, 90s rest", null],
    ["4 x 1200s @ 10k pace, 2 min jog", null],
    ["3 x 2000s, 3 min rest", null],
    ["20 min easy, then 400s and 200s", null],
    ["40 min easy, 10:30 pace", 40],
    ["40 min easy at 10:30 mile pace", 40],
    ["45 min @ 10:30", 45],
    ["3 x 10 min at 10:30 min/mile, 2 min jog", 32],
    ["10 x 30s on 30s off, 20 min easy", 30],
    ["30 min easy, rest 100s", 32],
    ["30 min easy, 100s recovery", 32],
  ])("reads %j as %s (rep distances and clock paces)", (text, minutes) => {
    expect(readWrittenMinutes(text)).toBe(minutes);
  });

  it("reads a timed format's clock whatever is done inside it", () => {
    expect(readWrittenMinutes("AMRAP 20 min: 5 pull-ups, 10 push-ups, 15 air squats")).toBe(20);
    expect(readWrittenMinutes("EMOM 12 min: 10 wall balls")).toBe(12);
    expect(readWrittenMinutes("Every 2 min x 10: 250m row")).toBe(20);
    expect(readWrittenMinutes("Every 90 seconds for 15 min: 12 cal row")).toBe(15);
  });

  it("does not read a session with work it gives no time for", () => {
    for (const text of [
      "6x800m at 5k pace with 2 min jog recovery",
      "5 x 1 km at threshold",
      "8 km easy, conversational pace",
      "5k easy run",
      "8.1 km, 45:00",
      "15 min warm-up, 5 x 1 km @ threshold, 10 min cool-down",
      "3x5 Back Squat, 3 min rest",
      "1km run, 100 wall balls, 1km run",
      "Easy run 45 min + 4 x 100m strides",
      "For time: 100 burpees",
    ]) {
      expect(readWrittenMinutes(text), text).toBeNull();
    }
  });

  it("does not read text with no lengths, or lengths too small or large to be the session", () => {
    expect(readWrittenMinutes("Conversational easy aerobic")).toBeNull();
    expect(readWrittenMinutes("Complete rest or light walk")).toBeNull();
    expect(readWrittenMinutes("3 rounds, 90s rest between sets")).toBeNull();
    expect(readWrittenMinutes("Hold 2 min")).toBeNull();
    expect(readWrittenMinutes("Ride 6h")).toBeNull();
    expect(readWrittenMinutes("")).toBeNull();
    expect(readWrittenMinutes(null)).toBeNull();
  });

  it("stays linear on long runs of whitespace", () => {
    const text = `40${" ".repeat(50_000)}x`;
    const started = performance.now();
    expect(readWrittenMinutes(text)).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("readWrittenSessionMinutes", () => {
  it("reads the main workout, adding the accessory work when it states its minutes", () => {
    expect(readWrittenSessionMinutes({ focus: "Easy run", mainWorkout: "40 min easy", accessory: null })).toBe(40);
    expect(
      readWrittenSessionMinutes({ focus: "Easy run", mainWorkout: "40 min easy", accessory: "Core circuit 15 min" }),
    ).toBe(55);
    expect(
      readWrittenSessionMinutes({ focus: "Easy run", mainWorkout: "40 min easy", accessory: "3x10 lunges" }),
    ).toBe(40);
  });

  it("falls back to the title when the main workout says nothing about time", () => {
    expect(readWrittenSessionMinutes({ focus: "Long run 90 min", mainWorkout: "Conversational pace" })).toBe(90);
    expect(readWrittenSessionMinutes({ focus: "Easy run", mainWorkout: "Conversational pace" })).toBeNull();
  });
});
