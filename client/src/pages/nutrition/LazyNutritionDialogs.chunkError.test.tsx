import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LazyCustomFoodDialog } from "./LazyNutritionDialogs";

// What a dialog chunk a deploy removed does: its dynamic import rejects.
vi.mock("./CustomFoodDialog", () => {
  throw new TypeError(
    "Failed to fetch dynamically imported module: /assets/CustomFoodDialog-0ld.js",
  );
});

const RELOAD_KEY = "fitai-chunk-reload-at";
const reload = vi.fn();
const originalLocation = globalThis.location;

// The lazy dialogs sit behind their own feature boundary: once the one
// automatic reload has been spent, a chunk that still fails shows that
// dialog's fallback instead of taking down the Nutrition page around it.
describe("LazyNutritionDialogs chunk failure", () => {
  beforeEach(() => {
    reload.mockReset();
    sessionStorage.clear();
    Object.defineProperty(globalThis, "location", { configurable: true, value: { reload } });
    // React and Sentry log the boundary-caught error; keep the output readable.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "location", { configurable: true, value: originalLocation });
    vi.restoreAllMocks();
  });

  it("shows the custom-food fallback and keeps the rest of the page when the chunk is gone after a reload", async () => {
    // The page already reloaded for a stale chunk moments ago.
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));

    render(
      <>
        <p>Daily totals</p>
        <LazyCustomFoodDialog state={{ mode: "create" }} onClose={vi.fn()} />
      </>,
    );

    expect(await screen.findByTestId("feature-error-custom-food")).toHaveTextContent(
      "Custom food couldn't load",
    );
    expect(screen.getByText("Daily totals")).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });
});
