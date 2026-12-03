import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  DeferredLogFoodDialog,
  LazyCustomFoodDialog,
  LazyMealTargetDialog,
  LazyRecipeBuilderDialog,
  LazyTargetsDialog,
} from "./LazyNutritionDialogs";

const loads = vi.hoisted(() => ({ targets: 0, meal: 0 }));

vi.mock("./TargetsDialog", () => {
  loads.targets += 1;
  return {
    TargetsDialog: ({ open }: { open: boolean }) => (
      <div data-testid="targets-dialog" data-open={String(open)} />
    ),
  };
});

vi.mock("./MealTargetDialog", () => {
  loads.meal += 1;
  return {
    MealTargetDialog: ({ state }: { state: unknown }) => (
      <div data-testid="meal-target-dialog" data-open={String(state !== null)} />
    ),
  };
});

vi.mock("./CustomFoodDialog", () => ({
  CustomFoodDialog: ({ state }: { state: { mode: string } | null }) => (
    <div data-testid="custom-food-dialog" data-mode={state?.mode ?? "closed"} />
  ),
}));

vi.mock("./RecipeBuilderDialog", () => ({
  RecipeBuilderDialog: ({ open }: { open: boolean }) => (
    <div data-testid="recipe-builder-dialog" data-open={String(open)} />
  ),
}));

vi.mock("./LogFoodDialog", () => ({
  LogFoodDialog: ({ state }: { state: unknown }) => (
    <div data-testid="log-food-dialog" data-open={String(state !== null)} />
  ),
}));

// The tests share one module load and run in order: the closed checks must
// run before any test that opens a dialog and loads its module.
describe("LazyNutritionDialogs", { shuffle: false }, () => {
  it("renders nothing and loads no dialog code while closed", () => {
    const { container } = render(
      <>
        <LazyTargetsDialog open={false} current={null} onClose={vi.fn()} />
        <LazyMealTargetDialog state={null} onClose={vi.fn()} />
      </>,
    );

    expect(container).toBeEmptyDOMElement();
    expect(loads).toEqual({ targets: 0, meal: 0 });
  });

  it("loads a dialog on first open and keeps it mounted after close", async () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <LazyTargetsDialog open={false} current={null} onClose={onClose} />,
    );

    rerender(<LazyTargetsDialog open current={null} onClose={onClose} />);
    expect(await screen.findByTestId("targets-dialog")).toHaveAttribute("data-open", "true");
    expect(loads.targets).toBe(1);

    // Staying mounted keeps the Radix close animation and in-dialog state.
    rerender(<LazyTargetsDialog open={false} current={null} onClose={onClose} />);
    expect(screen.getByTestId("targets-dialog")).toHaveAttribute("data-open", "false");
    expect(loads.meal).toBe(0);
  });

  it("mounts a deferred sheet while closed so its chunk loads before the first tap", async () => {
    const props = {
      state: null,
      date: "2026-11-30",
      onClose: vi.fn(),
      todayTotals: { calories: 0, proteinG: 0, carbsG: 0, fatG: 0 },
      effectiveTarget: null,
    } as unknown as Parameters<typeof DeferredLogFoodDialog>[0];
    render(<DeferredLogFoodDialog {...props} />);

    expect(await screen.findByTestId("log-food-dialog")).toHaveAttribute("data-open", "false");
  });

  it("opens a state-driven dialog once its state is set and keeps it mounted after it clears", async () => {
    const onClose = vi.fn();
    const onCreated = vi.fn();
    const { rerender } = render(
      <LazyCustomFoodDialog state={null} onClose={onClose} onCreated={onCreated} />,
    );
    expect(screen.queryByTestId("custom-food-dialog")).not.toBeInTheDocument();

    rerender(
      <LazyCustomFoodDialog state={{ mode: "create" }} onClose={onClose} onCreated={onCreated} />,
    );
    expect(await screen.findByTestId("custom-food-dialog")).toHaveAttribute("data-mode", "create");

    rerender(<LazyCustomFoodDialog state={null} onClose={onClose} onCreated={onCreated} />);
    expect(screen.getByTestId("custom-food-dialog")).toHaveAttribute("data-mode", "closed");
  });

  it("mounts a dialog that is already open on its first render", async () => {
    render(
      <>
        <LazyMealTargetDialog
          state={
            { mealType: "breakfast" } as unknown as Parameters<
              typeof LazyMealTargetDialog
            >[0]["state"]
          }
          onClose={vi.fn()}
        />
        <LazyRecipeBuilderDialog open recipeId={null} prefill={null} onClose={vi.fn()} />
      </>,
    );

    expect(await screen.findByTestId("meal-target-dialog")).toHaveAttribute("data-open", "true");
    expect(await screen.findByTestId("recipe-builder-dialog")).toHaveAttribute("data-open", "true");
  });
});
