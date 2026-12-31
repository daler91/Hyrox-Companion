import type { Food } from "@shared/schema";

/** Shown with a food someone else made, wherever an athlete can pick one. */
export const SHARED_FOOD_LABEL = "Shared by another athlete";

/**
 * A custom food another athlete made and shared with everyone. Nobody checks
 * those, so the name and numbers are only as good as whoever typed them.
 *
 * Told by the missing owner: the server blanks it on any food that isn't the
 * reader's own (redactFoodOwner), and a provider's food isn't "custom".
 */
export function isSharedByAnotherAthlete(food: Pick<Food, "source" | "createdByUserId">): boolean {
  return food.source === "custom" && food.createdByUserId == null;
}
