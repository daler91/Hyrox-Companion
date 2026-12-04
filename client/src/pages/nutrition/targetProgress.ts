import { round1 } from "@shared/numeric";
import type { NutritionMacroTotals, NutritionTarget } from "@shared/schema";

// ⚡ Bolt: kept apart from `./utils` so the Timeline's FuellingDayChip can import
// it without the rest of the Nutrition page helpers. `./utils` pulls in
// `@shared/nutritionScaling` and `@shared/schema/micros`, and its chunk is shared
// with the Nutrition route. Importing this one function from there put all of
// that in the Timeline route's first download (see .jules/bolt.md, 2026-12-04).
// This module needs only `round1`. `./utils` re-exports it, so Nutrition callers
// are unchanged.

/** One macro's progress toward its target (FR-5.2). `pct` is uncapped (can exceed 100). */
export interface TargetProgressRow {
  key: "calories" | "protein" | "carb" | "fat";
  label: string;
  value: number;
  target: number;
  pct: number;
  remaining: number;
}

const TARGET_FIELDS = [
  { key: "calories", targetKey: "calories", label: "Calories" },
  { key: "protein", targetKey: "proteinG", label: "Protein" },
  { key: "carb", targetKey: "carbG", label: "Carbs" },
  { key: "fat", targetKey: "fatG", label: "Fat" },
] as const;

/** The macro fields any target shape must carry to drive progress (a baseline
 *  `NutritionTarget` or a day's periodised `EffectiveTargetSummary`). */
export type TargetLike = Pick<NutritionTarget, "calories" | "proteinG" | "carbG" | "fatG">;

/**
 * Today's totals against the current target, one row per macro the user has set
 * a goal for (unset/zero goals are skipped). Display-only; pure.
 */
export function computeTargetProgress(
  totals: NutritionMacroTotals,
  target: TargetLike | null,
): TargetProgressRow[] {
  if (!target) return [];
  const rows: TargetProgressRow[] = [];
  for (const f of TARGET_FIELDS) {
    const goal = target[f.targetKey];
    if (goal == null || goal <= 0) continue;
    const value = totals[f.key];
    rows.push({
      key: f.key,
      label: f.label,
      value,
      target: goal,
      pct: Math.round((value / goal) * 100),
      remaining: round1(goal - value),
    });
  }
  return rows;
}
