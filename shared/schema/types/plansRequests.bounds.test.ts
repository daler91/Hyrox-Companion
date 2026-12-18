import { describe, expect, it } from "vitest";

import { planDayReparseBodySchema } from "./plansRequests";
import { MAX_WORKOUT_TEXT_LEN } from "./workouts";

// The reparse body goes to the AI provider and is saved on success, so its
// free text must be bounded like the workout reparse sibling.
describe("planDayReparseBodySchema free-text bounds", () => {
  it.each(["mainWorkout", "accessory"])("accepts %s at the limit", (field) => {
    expect(planDayReparseBodySchema.safeParse({ [field]: "a".repeat(MAX_WORKOUT_TEXT_LEN) }).success).toBe(true);
  });

  it.each(["mainWorkout", "accessory"])("rejects %s over the limit", (field) => {
    const result = planDayReparseBodySchema.safeParse({ [field]: "a".repeat(MAX_WORKOUT_TEXT_LEN + 1) });
    expect(result.success).toBe(false);
    expect(result.error?.issues.some((i) => i.path.includes(field) && i.code === "too_big")).toBe(true);
  });

  it("still accepts null and omitted fields", () => {
    expect(planDayReparseBodySchema.safeParse({ mainWorkout: null }).success).toBe(true);
    expect(planDayReparseBodySchema.safeParse({}).success).toBe(true);
  });
});
