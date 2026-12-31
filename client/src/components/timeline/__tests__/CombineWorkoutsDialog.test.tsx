import type { TimelineEntry } from "@shared/schema";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { CombineWorkoutsDialog } from "../combine-workouts-dialog";

function entry(
  id: string,
  focus: string,
  mainWorkout: string,
  over: Partial<TimelineEntry> = {},
): TimelineEntry {
  return {
    id,
    date: "2026-05-01",
    type: "logged",
    status: "completed",
    focus,
    mainWorkout,
    accessory: null,
    notes: null,
    workoutLogId: `wl-${id}`,
    duration: 30,
    ...over,
  };
}

function renderDialog(
  entry1 = entry("a", "Manual run", "5 km"),
  entry2 = entry("b", "Strava run", "5.1 km"),
) {
  const onConfirm = vi.fn();
  render(
    <CombineWorkoutsDialog
      open
      onOpenChange={vi.fn()}
      entry1={entry1}
      entry2={entry2}
      onConfirm={onConfirm}
      isPending={false}
    />,
  );
  return { onConfirm, user: userEvent.setup() };
}

describe("CombineWorkoutsDialog", () => {
  // Radix's radio measures its hidden input; jsdom has no ResizeObserver.
  beforeAll(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  // U17 (CODEBASE_ANALYSIS_2026-10-03): the three groups share option labels,
  // so each needs its field heading as its accessible name.
  it("names each field's radio group after its heading", () => {
    renderDialog();

    for (const name of ["Focus", "Main Workout", "Notes"]) {
      const group = screen.getByRole("radiogroup", { name });
      expect(within(group).getAllByRole("radio")).toHaveLength(4);
    }
  });

  it("merges with the sources chosen per field", async () => {
    const { onConfirm, user } = renderDialog();

    const focus = screen.getByRole("radiogroup", { name: "Focus" });
    await user.click(within(focus).getByRole("radio", { name: "Workout 2" }));
    await user.click(screen.getByTestId("button-confirm-combine"));

    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ date: "2026-05-01", focus: "Strava run", mainWorkout: "5 km\n---\n5.1 km", duration: 60 }),
      false,
    );
  });

  it("saves the athlete's own words for a field set to custom", async () => {
    const { onConfirm, user } = renderDialog();

    const focus = screen.getByRole("radiogroup", { name: "Focus" });
    await user.click(within(focus).getByRole("radio", { name: "Custom" }));
    await user.type(screen.getByRole("textbox", { name: "Custom focus" }), "Track night");
    await user.click(screen.getByTestId("button-confirm-combine"));

    expect(onConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ focus: "Track night", mainWorkout: "5 km\n---\n5.1 km" }),
      false,
    );
  });

  describe("with a workout and its device import", () => {
    const typed = entry("typed", "Easy run", "10 km easy", {
      source: "manual",
      duration: 50,
      notes: "Felt good",
    });
    const imported = entry("import", "Run", "Run", {
      source: "strava",
      duration: 49,
      calories: 610,
      notes: "Morning Run",
    });
    const same = () => screen.getByRole("radio", { name: "The same session, recorded twice" });
    const parts = () => screen.getByRole("radio", { name: "Two parts of one workout" });

    it.each([
      ["logged first", typed, imported],
      ["imported first", imported, typed],
    ])("counts one session once and keeps the athlete's own text, %s", async (_label, first, second) => {
      const { onConfirm, user } = renderDialog(first, second);

      await user.click(same());

      expect(screen.getByText("50 min")).toBeInTheDocument();
      expect(screen.getByText("610 cal")).toBeInTheDocument();
      await user.click(screen.getByTestId("button-confirm-combine"));
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          focus: "Easy run",
          mainWorkout: "10 km easy",
          duration: 50,
          calories: 610,
        }),
        true,
      );
    });

    it("asks before it combines, as adding up and counting once are both possible", async () => {
      const { onConfirm, user } = renderDialog(typed, imported);

      expect(same()).not.toBeChecked();
      expect(parts()).not.toBeChecked();
      expect(screen.getByTestId("button-confirm-combine")).toBeDisabled();

      await user.click(parts());

      expect(screen.getByText("99 min")).toBeInTheDocument();
      await user.click(screen.getByTestId("button-confirm-combine"));
      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ focus: "Easy run + Run", duration: 99 }),
        false,
      );
    });

    it("keeps a field the athlete picked when they change their answer", async () => {
      const { onConfirm, user } = renderDialog(typed, imported);
      const focus = screen.getByRole("radiogroup", { name: "Focus" });

      await user.click(within(focus).getByRole("radio", { name: "Workout 2" }));
      await user.click(same());
      await user.click(screen.getByTestId("button-confirm-combine"));

      expect(onConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ focus: "Run", mainWorkout: "10 km easy" }),
        true,
      );
    });

    it("falls back to the import's text where the athlete wrote none", async () => {
      const { onConfirm, user } = renderDialog({ ...typed, mainWorkout: "" }, imported);

      await user.click(same());
      await user.click(screen.getByTestId("button-confirm-combine"));

      expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ mainWorkout: "Run" }), true);
    });
  });
});
