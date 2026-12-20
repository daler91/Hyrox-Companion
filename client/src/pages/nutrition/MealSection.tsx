import { totalNutrition } from "@shared/nutritionScaling";
import type {
  FoodLogEntryWithNutrition,
  MealFuelTarget,
  MealRole,
  MealType,
  NutritionMacroTotals,
} from "@shared/schema";
import { ChefHat, CopyPlus, Loader2, Pencil, RotateCw, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import { useState } from "react";

import { ConfirmDialog } from "@/components/timeline/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { DataList } from "@/components/ui/data-list";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

import { FavoriteStarButton } from "./FavoriteStarButton";
import { MacroProgressBar } from "./MacroProgressBar";
import { computeTargetProgress } from "./utils";

interface MealSectionProps {
  readonly label: string;
  readonly mealType: MealType;
  readonly entries: readonly FoodLogEntryWithNutrition[];
  /** The day's fuel target for this meal (per-meal fuelling), or null. */
  readonly target?: MealFuelTarget | null;
  readonly onEdit: (entry: FoodLogEntryWithNutrition) => void;
  readonly onDelete: (id: string) => void;
  readonly deletingId?: string;
  /** Open the per-meal target override editor (only shown when a target exists). */
  readonly onEditTarget?: (mealType: MealType) => void;
  /** One-tap re-log of this entry (same food, portion and meal) onto today. */
  readonly onLogAgain?: (entry: FoodLogEntryWithNutrition) => void;
  /** True while a quick-log mutation is in flight — disables all "Log again" buttons. */
  readonly logAgainPending?: boolean;
  /** Copy just this meal from the previous day into the viewed day. */
  readonly onCopyYesterday?: (mealType: MealType) => void;
  readonly copyYesterdayPending?: boolean;
  /** Save this meal's entries as a recipe (shown for meals with 2+ entries). */
  readonly onSaveAsRecipe?: (mealType: MealType) => void;
}

const ROLE_CAPTION: Record<MealRole, string> = {
  pre_workout_fast_carbs: "Pre-workout fuel",
  post_workout_recovery: "Post-workout refuel",
  standard: "",
  flex_remainder: "Flexible",
};

/**
 * This meal's total, raw-summed then rounded once — the same way the day header
 * is computed.
 *
 * Summing each entry's already-rounded `nutrition` instead meant the meals never
 * added up to the day: every entry contributed its own rounding error, and the
 * header rounded only at the end (audit M22).
 */
function sumNutrition(entries: readonly FoodLogEntryWithNutrition[]): NutritionMacroTotals {
  return totalNutrition(entries.map((e) => ({ per100g: e.per100g, quantityG: e.quantityG })));
}

/** One meal's fuel target + logged entries (per-meal fuelling). Shows the target
 *  even before anything is logged; hidden only when there's neither a target nor
 *  an entry. */
export function MealSection({
  label,
  mealType,
  entries,
  target,
  onEdit,
  onDelete,
  deletingId,
  onEditTarget,
  onLogAgain,
  logAgainPending,
  onCopyYesterday,
  copyYesterdayPending,
  onSaveAsRecipe,
}: MealSectionProps) {
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);
  if (entries.length === 0 && !target) return null;

  const logged = sumNutrition(entries);
  // Per-macro progress toward the meal target (carb/protein/fat bars; calories
  // sit in the header). Reuses the daily header's progress maths so the two agree.
  const macroRows = target
    ? computeTargetProgress(logged, {
        calories: target.calories,
        proteinG: target.proteinG,
        carbG: target.carbG,
        fatG: target.fatG,
      }).filter((r) => r.key !== "calories")
    : [];
  const isCustomTarget = !!target?.reasonCodes.includes("user_override");
  let caption = "";
  if (target) caption = isCustomTarget ? "Custom" : ROLE_CAPTION[target.role];

  return (
    <section data-testid={`meal-section-${label.toLowerCase()}`}>
      <header className="px-1">
        <div className="flex items-center justify-between">
          <div className="flex items-baseline gap-2">
            <h2 className="text-sm font-semibold">{label}</h2>
            {caption && <span className="text-[11px] font-medium text-primary">{caption}</span>}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-xs text-muted-foreground tabular-nums">
              {target
                ? `${Math.round(logged.calories)} / ${Math.round(target.calories)} kcal`
                : `${Math.round(logged.calories)} kcal`}
            </span>
            {onSaveAsRecipe && entries.length >= 2 && (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="text-muted-foreground"
                      aria-label={`Save ${label.toLowerCase()} as a recipe`}
                      onClick={() => onSaveAsRecipe(mealType)}
                      data-testid={`button-save-recipe-${mealType}`}
                    >
                      <ChefHat className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>Save as recipe</p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            )}
            {target && onEditTarget && (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="text-muted-foreground"
                      aria-label={`Adjust ${label} target`}
                      onClick={() => onEditTarget(mealType)}
                      data-testid={`button-edit-meal-target-${mealType}`}
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>Adjust target</p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            )}
          </div>
        </div>
        {target && (
          <div className="mt-1.5 space-y-1" data-testid={`meal-target-${mealType}`}>
            {macroRows.length > 0 && (
              <div className="grid grid-cols-3 gap-2">
                {macroRows.map((r) => (
                  <div key={r.key}>
                    <div className="flex items-center justify-between text-[10px] tabular-nums text-muted-foreground">
                      <span>{r.label}</span>
                      <span>
                        {Math.round(r.value)}/{Math.round(r.target)}g
                      </span>
                    </div>
                    <MacroProgressBar
                      pct={r.pct}
                      label={r.label}
                      value={r.value}
                      target={r.target}
                    />
                  </div>
                ))}
              </div>
            )}
            <p className="text-[11px] text-muted-foreground">{target.rationale}</p>
          </div>
        )}
      </header>

      {entries.length > 0 ? (
        <DataList className="mt-1 divide-y rounded-md border">
          {entries.map((e) => (
            <li key={e.id} className="flex items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">
                  {e.name}
                  {(e.entryMethod === "nl" || e.entryMethod === "photo") && (
                    <Sparkles
                      className="ml-1 inline h-3 w-3 align-baseline text-primary"
                      aria-label="Logged with AI"
                      data-testid={`ai-badge-${e.id}`}
                    />
                  )}
                </p>
                <p className="text-xs text-muted-foreground">
                  {Math.round(e.quantityG)} g · {e.nutrition.calories} kcal · P{e.nutrition.protein}{" "}
                  C{e.nutrition.carb} F{e.nutrition.fat}
                </p>
              </div>
              <TooltipProvider>
                <div className="flex shrink-0 items-center gap-1">
                  <FavoriteStarButton foodId={e.foodId} foodName={e.name} />

                  {onLogAgain && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
                          aria-label={`Log ${e.name} again today`}
                          aria-disabled={logAgainPending}
                          onClick={(evt) => {
                            if (logAgainPending) {
                              evt.preventDefault();
                            } else {
                              onLogAgain(e);
                            }
                          }}
                          data-testid={`button-log-again-${e.id}`}
                        >
                          {logAgainPending ? (
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                          ) : (
                            <RotateCw className="h-4 w-4" aria-hidden="true" />
                          )}
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p>{logAgainPending ? "Logging…" : "Log again today"}</p>
                      </TooltipContent>
                    </Tooltip>
                  )}

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Edit ${e.name}`}
                        onClick={() => onEdit(e)}
                        data-testid={`button-edit-${e.id}`}
                      >
                        <Pencil className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      <p>Edit {e.name}</p>
                    </TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Delete ${e.name}`}
                        onClick={() => setPendingDelete({ id: e.id, name: e.name })}
                        disabled={deletingId === e.id}
                        data-testid={`button-delete-${e.id}`}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      <p>Delete {e.name}</p>
                    </TooltipContent>
                  </Tooltip>
                </div>
              </TooltipProvider>
            </li>
          ))}
        </DataList>
      ) : (
        <div
          className="mt-1 flex min-h-9 items-center justify-between gap-2 rounded-md border border-dashed px-3 py-1.5"
          data-testid={`meal-empty-${mealType}`}
        >
          <p className="text-xs text-muted-foreground">Nothing logged yet.</p>
          {onCopyYesterday && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 shrink-0 text-xs"
              onClick={() => onCopyYesterday(mealType)}
              disabled={copyYesterdayPending}
              aria-label={`Copy yesterday's ${label.toLowerCase()}`}
              data-testid={`button-copy-yesterday-${mealType}`}
            >
              <CopyPlus className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" /> Copy yesterday&apos;s
            </Button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title="Delete food entry?"
        description={`"${pendingDelete?.name}" will be removed from this meal.`}
        confirmText="Delete"
        isDestructive
        isPending={deletingId === pendingDelete?.id}
        onConfirm={() => {
          if (!pendingDelete) return;
          onDelete(pendingDelete.id);
          setPendingDelete(null);
        }}
        confirmTestId="confirm-delete-food-log"
        cancelTestId="cancel-delete-food-log"
      />
    </section>
  );
}
