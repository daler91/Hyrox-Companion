import type { RecipeListItem } from "@shared/schema";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { makeFood } from "@/test/factories/foodFactory";
import { renderWithClient } from "@/test/support/renderWithClient";

import { MyFoodsSection } from "./MyFoodsSection";

// Each custom food carries a favourite star, which reads the favourites query.
vi.mock("@/lib/api", () => ({
  api: {
    nutrition: {
      listCustomFoods: vi.fn(),
      deleteCustomFood: vi.fn(),
      listRecipes: vi.fn(),
      deleteRecipe: vi.fn(),
      listFavorites: vi.fn().mockResolvedValue([]),
    },
  },
  QUERY_KEYS: {
    nutritionCustomFoods: ["/api/v1/nutrition/custom-foods"],
    nutritionRecipes: ["/api/v1/nutrition/recipes"],
    nutritionFavorites: ["/api/v1/nutrition/favorites"],
  },
}));

const OAT_BAR = makeFood({ id: "f1", source: "custom", sourceId: null, name: "Oat bar" });
const RACE_GEL = makeFood({ id: "f2", source: "custom", sourceId: null, name: "Race gel" });
const CHILLI: RecipeListItem = { id: "r1", name: "Chilli", servings: 4, foodId: "f10" };
const PORRIDGE: RecipeListItem = { id: "r2", name: "Porridge", servings: 1, foodId: "f11" };

function renderSection() {
  const onEditFood = vi.fn();
  const onEditRecipe = vi.fn();
  renderWithClient(<MyFoodsSection onEditFood={onEditFood} onEditRecipe={onEditRecipe} />);
  return { onEditFood, onEditRecipe };
}

/** The names in the one list on screen, in order. */
function listedNames() {
  return within(screen.getByRole("list"))
    .getAllByRole("listitem")
    .map((row) => row.textContent);
}

describe("MyFoodsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.nutrition.listCustomFoods).mockResolvedValue([]);
    vi.mocked(api.nutrition.listRecipes).mockResolvedValue([]);
  });

  it("lists the athlete's recipes, and edits and deletes the one picked", async () => {
    vi.mocked(api.nutrition.listRecipes).mockResolvedValue([CHILLI, PORRIDGE]);
    vi.mocked(api.nutrition.deleteRecipe).mockResolvedValue({ success: true });
    const user = userEvent.setup();
    const { onEditRecipe, onEditFood } = renderSection();

    expect(await screen.findByText("Recipes")).toBeInTheDocument();
    expect(listedNames()).toEqual(["Chilli", "Porridge"]);
    // No custom foods, so no empty list under a heading of its own.
    expect(screen.queryByText("Custom foods")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Edit Porridge" }));
    expect(onEditRecipe).toHaveBeenCalledExactlyOnceWith("r2");
    expect(onEditFood).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Delete Porridge" }));
    const dialog = screen.getByRole("alertdialog", { name: "Delete recipe?" });
    expect(dialog).toHaveTextContent('"Porridge" will be permanently deleted.');
    // Nothing goes until the athlete confirms.
    expect(api.nutrition.deleteRecipe).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("confirm-delete-my-food"));

    await waitFor(() => {
      expect(api.nutrition.deleteRecipe).toHaveBeenCalledExactlyOnceWith("r2");
    });
    expect(api.nutrition.deleteCustomFood).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
  });

  it("lists the athlete's custom foods, and edits and deletes the one picked", async () => {
    vi.mocked(api.nutrition.listCustomFoods).mockResolvedValue([OAT_BAR, RACE_GEL]);
    vi.mocked(api.nutrition.deleteCustomFood).mockResolvedValue({ success: true });
    const user = userEvent.setup();
    const { onEditRecipe, onEditFood } = renderSection();

    expect(await screen.findByText("Custom foods")).toBeInTheDocument();
    expect(listedNames()).toEqual(["Oat bar", "Race gel"]);
    expect(screen.queryByText("Recipes")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Edit Race gel" }));
    // The whole food, since the edit dialog fills its form from it.
    expect(onEditFood).toHaveBeenCalledExactlyOnceWith(RACE_GEL);
    expect(onEditRecipe).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Delete Race gel" }));
    const dialog = screen.getByRole("alertdialog", { name: "Delete custom food?" });
    expect(dialog).toHaveTextContent('"Race gel" will be permanently deleted.');
    expect(api.nutrition.deleteCustomFood).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("confirm-delete-my-food"));

    await waitFor(() => {
      expect(api.nutrition.deleteCustomFood).toHaveBeenCalledExactlyOnceWith("f2");
    });
    expect(api.nutrition.deleteRecipe).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
  });

  it.each([
    { kind: "recipe", first: "Chilli", other: "Porridge", remove: api.nutrition.deleteRecipe },
    {
      kind: "custom food",
      first: "Oat bar",
      other: "Race gel",
      remove: api.nutrition.deleteCustomFood,
    },
  ])(
    "asks about no other $kind until the delete under way is done",
    async ({ kind, first, other, remove }) => {
      vi.mocked(api.nutrition.listRecipes).mockResolvedValue([CHILLI, PORRIDGE]);
      vi.mocked(api.nutrition.listCustomFoods).mockResolvedValue([OAT_BAR, RACE_GEL]);
      const deletion = Promise.withResolvers<{ success: boolean }>();
      vi.mocked(remove).mockReturnValue(deletion.promise);
      const user = userEvent.setup();
      renderSection();

      await user.click(await screen.findByRole("button", { name: `Delete ${first}` }));
      await user.click(screen.getByTestId("confirm-delete-my-food"));
      // Confirming closes the dialog while the delete is still on its way.
      const deleteOther = screen.getByRole("button", { name: `Delete ${other}` });
      expect(deleteOther).toHaveAttribute("aria-disabled", "true");
      await user.click(deleteOther);
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

      deletion.resolve({ success: true });
      await waitFor(() => {
        expect(deleteOther).toHaveAttribute("aria-disabled", "false");
      });
      await user.click(deleteOther);
      expect(screen.getByRole("alertdialog", { name: `Delete ${kind}?` })).toHaveTextContent(
        `"${other}" will be permanently deleted.`,
      );
      expect(remove).toHaveBeenCalledTimes(1);
    },
  );
});
