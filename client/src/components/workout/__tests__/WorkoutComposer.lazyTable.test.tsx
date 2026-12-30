import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import { WorkoutComposer } from "../WorkoutComposer";

type ComposerProps = ComponentProps<typeof WorkoutComposer>;

// Holds the table's module back, as a slow connection would.
const tableChunk = vi.hoisted(() => {
  let release: () => void = () => undefined;
  const loaded = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { loaded, release: () => release() };
});

vi.mock("@/components/workout/DraftExerciseTable", async (importOriginal) => {
  await tableChunk.loaded;
  return await importOriginal<typeof import("@/components/workout/DraftExerciseTable")>();
});

function composerProps(overrides: Partial<ComposerProps>): ComposerProps {
  return {
    freeText: "",
    setFreeText: vi.fn(),
    exerciseBlocks: [],
    exerciseData: {},
    addExercise: vi.fn(),
    updateBlock: vi.fn(),
    removeBlock: vi.fn(),
    reorderBlocks: vi.fn(),
    weightUnit: "kg",
    distanceUnit: "km",
    autoParsing: false,
    autoParseError: false,
    cancelAutoParse: vi.fn(),
    isListening: false,
    isSupported: false,
    interimTranscript: "",
    toggleListening: vi.fn(),
    stopListening: vi.fn(),
    toast: vi.fn(),
    defaultPanelOpen: true,
    ...overrides,
  } as Partial<ComposerProps> as ComposerProps;
}

describe("WorkoutComposer's code-split exercise table", () => {
  it("takes a description before the table has loaded, then shows a working table", async () => {
    const setFreeText = vi.fn();
    const addExercise = vi.fn();
    render(<WorkoutComposer {...composerProps({ setFreeText, addExercise })} />);

    expect(screen.getByTestId("exercise-table-loading")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("input-freetext"), { target: { value: "5x5 squat" } });
    expect(setFreeText).toHaveBeenCalled();

    await act(async () => {
      tableChunk.release();
      await tableChunk.loaded;
    });

    expect(await screen.findByTestId("exercise-table")).toBeInTheDocument();
    expect(screen.queryByTestId("exercise-table-loading")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("exercise-table-empty-add"));
    fireEvent.click(await screen.findByTestId("exercise-add-custom"));
    expect(addExercise).toHaveBeenCalledWith("custom", "New exercise");
  });
});
