import { minutes, minutesOrAbsent } from "@shared/units";
import { describe, expect, it } from "vitest";

import { sessionMinutes, toEstimateSet } from "./sessionMinutes";

const run = { exerciseName: "easy_run", distance: 8000, distanceUnit: "m" };

describe("sessionMinutes", () => {
  it("takes the logged duration over anything the sets say", () => {
    expect(sessionMinutes({ duration: minutes(50) }, [toEstimateSet(run, "km")])).toEqual({
      minutes: 50,
      estimated: false,
    });
  });

  it.each([null, 0])("estimates from the sets when the duration is %s, and says so", (duration) => {
    expect(
      sessionMinutes({ duration: minutesOrAbsent(duration) }, [toEstimateSet(run, "km")]),
    ).toEqual({ minutes: 44, estimated: true });
  });

  it("invents nothing for a log with no sets", () => {
    expect(sessionMinutes({ duration: null }, [])).toBeNull();
  });
});

describe("toEstimateSet", () => {
  it("prefers what was done to what was planned", () => {
    expect(
      toEstimateSet(
        {
          exerciseName: "easy_run",
          distance: 5000,
          plannedDistance: 8000,
          time: 30,
          plannedTime: 44,
        },
        "km",
      ),
    ).toMatchObject({ distance: 5000, time: 30 });
  });

  it("falls back to the prescription for a set with no actuals", () => {
    expect(
      toEstimateSet({ exerciseName: "easy_run", plannedDistance: 8000, plannedTime: 44 }, "km"),
    ).toMatchObject({
      distance: 8000,
      time: 44,
    });
  });

  it("names a custom set by its label", () => {
    expect(
      toEstimateSet({ exerciseName: "custom", customLabel: "Trail run" }, "km").exerciseName,
    ).toBe("Trail run");
  });
});
