import { round1 } from "@shared/numeric";
import type { Food, NutritionMacroTotals, RecipeWithIngredients } from "@shared/schema";
import { Loader2, Trash2 } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useCreateRecipe, useRecipe, useUpdateRecipe } from "@/hooks/useNutrition";

import { FoodSearch } from "./FoodSearch";
import { removeAt, updateAt } from "./utils";

interface Ingredient {
  foodId: string;
  name: string;
  quantityG: number;
  per100: NutritionMacroTotals;
}

/** Seed for creating a recipe from an already-logged meal ("save as recipe"):
 *  the meal's entries become the starting ingredient list. */
export interface RecipePrefill {
  name: string;
  ingredients: ReadonlyArray<{
    foodId: string;
    name: string;
    quantityG: number;
    /** The entry's nutrition at `quantityG`, as stored on the log entry. */
    nutrition: NutritionMacroTotals;
  }>;
}

function per100From(food: Food): NutritionMacroTotals {
  return {
    calories: food.caloriesPer100g ?? 0,
    protein: food.proteinPer100g ?? 0,
    carb: food.carbPer100g ?? 0,
    fat: food.fatPer100g ?? 0,
    fiber: food.fiberPer100g ?? 0,
  };
}

/** Recover per-100g values from a saved ingredient's nutrition at its quantity. */
function per100FromNutrition(n: NutritionMacroTotals, quantityG: number): NutritionMacroTotals {
  const f = quantityG > 0 ? 100 / quantityG : 0;
  return {
    calories: n.calories * f,
    protein: n.protein * f,
    carb: n.carb * f,
    fat: n.fat * f,
    fiber: n.fiber * f,
  };
}

function RecipeBuilderForm({
  initial,
  prefill,
  onClose,
}: {
  readonly initial: RecipeWithIngredients | null;
  readonly prefill: RecipePrefill | null;
  readonly onClose: () => void;
}) {
  const createRecipe = useCreateRecipe();
  const updateRecipe = useUpdateRecipe();

  const [name, setName] = useState(initial?.name ?? prefill?.name ?? "");
  const [servings, setServings] = useState(initial ? String(initial.servings) : "1");
  const [ingredients, setIngredients] = useState<Ingredient[]>(() => {
    if (initial) {
      return initial.ingredients.map((i) => ({
        foodId: i.foodId,
        name: i.name,
        quantityG: i.quantityG,
        per100: per100FromNutrition(i.nutrition, i.quantityG),
      }));
    }
    if (prefill) {
      return prefill.ingredients.map((i) => ({
        foodId: i.foodId,
        name: i.name,
        quantityG: i.quantityG,
        per100: per100FromNutrition(i.nutrition, i.quantityG),
      }));
    }
    return [];
  });

  const isPending = createRecipe.isPending || updateRecipe.isPending;
  const servingsNum = Number(servings);
  const valid = name.trim().length > 0 && ingredients.length > 0 && servingsNum > 0;
  const saveLabel = initial ? "Save" : "Create recipe";
  let saveBlockedReason: string | null = null;
  if (!isPending && !valid) {
    if (name.trim().length === 0) saveBlockedReason = "Give the recipe a name to save.";
    else if (ingredients.length === 0) saveBlockedReason = "Search below to add at least one ingredient.";
    else if (servingsNum <= 0) saveBlockedReason = "Enter how many servings this makes.";
  }

  const totals: NutritionMacroTotals = { calories: 0, protein: 0, carb: 0, fat: 0, fiber: 0 };
  for (const ing of ingredients) {
    const factor = ing.quantityG / 100;
    totals.calories += ing.per100.calories * factor;
    totals.protein += ing.per100.protein * factor;
    totals.carb += ing.per100.carb * factor;
    totals.fat += ing.per100.fat * factor;
    totals.fiber += ing.per100.fiber * factor;
  }
  const divisor = servingsNum > 0 ? servingsNum : 1;

  const addFood = (food: Food) => {
    setIngredients((prev) => [
      ...prev,
      {
        foodId: food.id,
        name: food.name,
        quantityG: Math.round(food.servingSizeG ?? 100),
        per100: per100From(food),
      },
    ]);
  };

  const updateIngredient = (i: number, patch: Partial<Ingredient>) =>
    setIngredients((prev) => updateAt(prev, i, patch));
  const removeIngredient = (i: number) => setIngredients((prev) => removeAt(prev, i));

  const submit = () => {
    if (!valid) return;
    const payload = {
      name: name.trim(),
      servings: servingsNum,
      ingredients: ingredients.map((i) => ({ foodId: i.foodId, quantityG: i.quantityG })),
    };
    if (initial) {
      updateRecipe.mutate({ id: initial.id, data: payload }, { onSuccess: onClose });
    } else {
      createRecipe.mutate(payload, { onSuccess: onClose });
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{initial ? "Edit recipe" : "New recipe"}</DialogTitle>
        <DialogDescription className="sr-only">
          {initial
            ? "Edit recipe ingredients and servings"
            : "Create a recipe from individual foods"}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div className="grid grid-cols-3 gap-3">
          <div className="col-span-2 space-y-1.5">
            <Label htmlFor="recipe-name">
              Name <span className="text-destructive">*</span>
            </Label>
            <Input
              id="recipe-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              aria-required="true"
              data-testid="input-recipe-name"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="recipe-servings">
              Servings <span className="text-destructive">*</span>
            </Label>
            <Input
              id="recipe-servings"
              type="number"
              min={1}
              inputMode="decimal"
              value={servings}
              onChange={(e) => setServings(e.target.value)}
              required
              aria-required="true"
              data-testid="input-recipe-servings"
            />
          </div>
        </div>

        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">Ingredients</p>
          {ingredients.length === 0 && (
            <p className="text-sm text-muted-foreground">Search below to add ingredients.</p>
          )}
          {ingredients.map((ing, i) => (
            <div key={ing.foodId + i} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm">{ing.name}</span>
              <Input
                type="number"
                inputMode="numeric"
                min={1}
                className="w-24"
                value={ing.quantityG}
                onChange={(e) => updateIngredient(i, { quantityG: Number(e.target.value) })}
                aria-label={`Quantity in grams for ${ing.name}`}
                data-testid={`input-ingredient-qty-${i}`}
              />
              <span className="w-10 text-right text-xs text-muted-foreground">g</span>
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${ing.name}`}
                      onClick={() => removeIngredient(i)}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>Remove {ing.name}</p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          ))}
          <FoodSearch onSelect={addFood} />
        </div>

        <div className="grid grid-cols-5 gap-2 rounded-md bg-muted/40 p-3 text-center">
          <PreviewCell
            label="kcal"
            value={Math.round(totals.calories / divisor)}
            testid="recipe-preview-calories"
          />
          <PreviewCell
            label="P"
            value={round1(totals.protein / divisor)}
            testid="recipe-preview-protein"
          />
          <PreviewCell
            label="C"
            value={round1(totals.carb / divisor)}
            testid="recipe-preview-carb"
          />
          <PreviewCell label="F" value={round1(totals.fat / divisor)} testid="recipe-preview-fat" />
          <PreviewCell
            label="Fib"
            value={round1(totals.fiber / divisor)}
            testid="recipe-preview-fiber"
          />
        </div>
        <p className="text-center text-[10px] text-muted-foreground">per serving</p>
      </div>

      {saveBlockedReason && (
        <output
          id="recipe-save-hint"
          className="block text-center text-xs text-muted-foreground"
          data-testid="text-recipe-save-blocked"
        >
          {saveBlockedReason}
        </output>
      )}

      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={isPending}>
          Cancel
        </Button>
        <Button
          onClick={submit}
          disabled={!valid || isPending}
          aria-busy={isPending}
          aria-describedby={saveBlockedReason ? "recipe-save-hint" : undefined}
          data-testid="button-save-recipe"
        >
          {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
          {isPending ? "Saving…" : saveLabel}
        </Button>
      </DialogFooter>
    </>
  );
}

function PreviewCell({
  label,
  value,
  testid,
}: {
  readonly label: string;
  readonly value: number;
  readonly testid: string;
}) {
  return (
    <div>
      <div className="text-sm font-semibold tabular-nums" data-testid={testid}>
        {value}
      </div>
      <div className="text-[10px] uppercase text-muted-foreground">{label}</div>
    </div>
  );
}

export function RecipeBuilderDialog({
  open,
  recipeId,
  prefill = null,
  onClose,
}: {
  readonly open: boolean;
  readonly recipeId: string | null;
  /** Create-mode seed from a logged meal; ignored when editing an existing recipe. */
  readonly prefill?: RecipePrefill | null;
  readonly onClose: () => void;
}) {
  const recipeQuery = useRecipe(open ? recipeId : null);
  const ready = !recipeId || recipeQuery.data !== undefined;

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto" data-testid="dialog-recipe">
        {ready ? (
          <RecipeBuilderForm
            key={recipeId ?? "create"}
            initial={recipeQuery.data ?? null}
            prefill={recipeId ? null : prefill}
            onClose={onClose}
          />
        ) : (
          <div className="flex justify-center p-6">
            <LoadingSpinner />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
