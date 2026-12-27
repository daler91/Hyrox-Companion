import type { TimelineEntry } from "@shared/schema";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api, QUERY_KEYS } from "@/lib/api";
import { queryClient } from "@/lib/queryClient";
import { makeTimelineEntry } from "@/test/factories/timelineEntryFactory";
import { renderWithBodyweight } from "@/test/support/renderWithBodyweight";

import { FuellingPlanPanel } from "./FuellingPlanPanel";

vi.mock("@/lib/api", () => ({
  api: {
    plans: { updateDayWithoutPlan: vi.fn().mockResolvedValue({}) },
    // Default: never resolves, so the deterministic seed is what tests observe unless
    // a test opts into a server estimate via mockResolvedValueOnce.
    nutrition: { getPlannedSessionEstimate: vi.fn(() => new Promise(() => {})) },
  },
  QUERY_KEYS: {
    preferences: ["/api/v1/preferences"],
    timeline: ["/api/v1/timeline"],
    nutritionDayPrefix: ["/api/v1/nutrition/summary"],
    nutritionRangePrefix: ["/api/v1/nutrition/summary-range"],
    nutritionPlannedSessionEstimate: (planDayId: string) => [
      "/api/v1/nutrition/planned-session-estimate",
      planDayId,
    ],
  },
}));

type Blocks = TimelineEntry["structureBlocks"];

const makeEntry = makeTimelineEntry;

function renderWithClient(ui: ReactNode, bodyweightKg: number | null = 75) {
  return renderWithBodyweight(ui, QUERY_KEYS.preferences, bodyweightKg);
}

/** An open sheet whose entry is swapped for another session, as a deep link does. */
function RetargetedPanel({ first, second }: { readonly first: TimelineEntry; readonly second: TimelineEntry }) {
  const [entry, setEntry] = useState(first);
  return (
    <>
      <button type="button" data-testid="retarget" onClick={() => setEntry(second)}>
        Open the next session
      </button>
      <FuellingPlanPanel entry={entry} />
    </>
  );
}

describe("FuellingPlanPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows nothing on a rest day, and asks the server for no estimate", () => {
    const { container } = renderWithClient(
      <FuellingPlanPanel
        entry={makeEntry({ type: "planned", focus: "Rest", mainWorkout: "Complete rest or light walk" })}
      />,
    );

    expect(container).toBeEmptyDOMElement();
    expect(api.nutrition.getPlannedSessionEstimate).not.toHaveBeenCalled();
  });

  it("shows a target estimated from the planned exercise table", () => {
    const entry = makeEntry({
      structureBlocks: [
        { sectionType: "main", formatType: "for_time", timeCapMinutes: 45 },
      ] as unknown as Blocks,
    });
    renderWithClient(<FuellingPlanPanel entry={entry} />);

    expect(screen.getByText("Before training")).toBeInTheDocument();
    expect(screen.getByTestId("fuelling-plan-pre-target")).toHaveTextContent("carbs");
    expect(screen.getByText("After training")).toBeInTheDocument();
    expect(screen.getByTestId("fuelling-plan-post-target")).toHaveTextContent("protein");
    expect(screen.getByTestId("fuelling-plan-estimate-note")).toBeInTheDocument();
  });

  it("prefers the saved expected values over the exercise-table estimate", async () => {
    const user = userEvent.setup();
    const entry = makeEntry({
      expectedDurationMin: 90,
      expectedRpe: 9,
      structureBlocks: [
        { sectionType: "main", formatType: "steady", durationMinutes: 20 },
      ] as unknown as Blocks,
    });
    renderWithClient(<FuellingPlanPanel entry={entry} />);

    // The adjusters are collapsed once a duration is known — open them first.
    await user.click(screen.getByTestId("fuelling-plan-adjust"));
    expect(screen.getByTestId("fuelling-plan-duration")).toHaveValue(90);
    expect(screen.queryByTestId("fuelling-plan-estimate-note")).not.toBeInTheDocument();
  });

  it("collapses the adjusters by default once a duration is known, and shows the assumption", () => {
    const entry = makeEntry({ expectedDurationMin: 60, expectedRpe: 7 });
    renderWithClient(<FuellingPlanPanel entry={entry} />);

    const adjust = screen.getByTestId("fuelling-plan-adjust");
    expect(adjust).toHaveTextContent("Adjust session estimate · 60 min · RPE 7");
    // <details> ancestor is closed so the controls are not exposed.
    expect(adjust.closest("details")).not.toHaveAttribute("open");
  });

  it("opens the adjusters by default when there is nothing to estimate from", () => {
    renderWithClient(<FuellingPlanPanel entry={makeEntry()} />);

    expect(screen.getByTestId("fuelling-plan-adjust").closest("details")).toHaveAttribute("open");
  });

  it("shows a baseline target plus a hint when there is nothing to estimate from", () => {
    renderWithClient(<FuellingPlanPanel entry={makeEntry()} />);

    expect(screen.getByTestId("fuelling-plan-hint")).toBeInTheDocument();
    expect(screen.getByTestId("fuelling-plan-post-target")).toHaveTextContent("carbs");
  });

  it("prompts for bodyweight when none is set", () => {
    renderWithClient(
      <FuellingPlanPanel entry={makeEntry({ expectedDurationMin: 60, expectedRpe: 6 })} />,
      null,
    );

    expect(screen.getByTestId("fuelling-plan-bodyweight-hint")).toBeInTheDocument();
  });

  it("swaps in the server estimate (personalized + AI) when the athlete hasn't overridden", async () => {
    const user = userEvent.setup();
    vi.mocked(api.nutrition.getPlannedSessionEstimate).mockResolvedValueOnce({
      planDayId: "day-1",
      durationMin: 48, // distinct from the local deterministic 9000 m estimate (~54)
      rpe: 3,
      rationale: "personalized to your pace",
      source: "sets",
      refined: true,
    });
    const entry = makeEntry({
      exerciseSets: [
        { exerciseName: "recovery_run", plannedDistance: 9000 },
      ] as unknown as TimelineEntry["exerciseSets"],
    });
    renderWithClient(<FuellingPlanPanel entry={entry} />);

    await user.click(screen.getByTestId("fuelling-plan-adjust"));
    await waitFor(() =>
      expect(screen.getByTestId("fuelling-plan-duration")).toHaveValue(48),
    );
  });

  // Tech debt #59: the panel seeded from the local estimate, which cannot know
  // the athlete's run pace, while the card's chip now starts from the
  // timeline's pace-personalised sessionEstimate; both start from the same seed.
  it("seeds from the timeline's sessionEstimate before the server estimate arrives", () => {
    const entry = makeEntry({
      exerciseSets: [
        { exerciseName: "recovery_run", plannedDistance: 9000 },
      ] as unknown as TimelineEntry["exerciseSets"],
      sessionEstimate: { durationMin: 47, rpe: 3, source: "sets", clamped: false },
    });
    renderWithClient(<FuellingPlanPanel entry={entry} />);

    // The local estimate for 9000 m is about 54 minutes.
    expect(screen.getByTestId("fuelling-plan-adjust")).toHaveTextContent("47 min · RPE 3");
  });

  it("persists an edited expected effort to the plan day", async () => {
    const user = userEvent.setup();
    renderWithClient(<FuellingPlanPanel entry={makeEntry({ expectedDurationMin: 60 })} />);

    await user.click(screen.getByTestId("fuelling-plan-adjust"));
    await user.click(screen.getByTestId("button-rpe-8"));

    await waitFor(() =>
      expect(api.plans.updateDayWithoutPlan).toHaveBeenCalledWith("day-1", { expectedRpe: 8 }),
    );
  });

  // CL12 (CODEBASE_ANALYSIS_2026-10-03): the debounce kept only the last
  // field changed, and closing the sheet inside the window dropped the save.
  it("saves every field changed within the debounce window in one patch", async () => {
    const user = userEvent.setup();
    renderWithClient(<FuellingPlanPanel entry={makeEntry({ expectedDurationMin: 60 })} />);

    await user.click(screen.getByTestId("fuelling-plan-adjust"));
    await user.click(screen.getByTestId("fuelling-plan-duration-increment"));
    await user.click(screen.getByTestId("button-rpe-7"));

    await waitFor(() =>
      expect(api.plans.updateDayWithoutPlan).toHaveBeenCalledWith("day-1", {
        expectedDurationMin: 65,
        expectedRpe: 7,
      }),
    );
    expect(api.plans.updateDayWithoutPlan).toHaveBeenCalledTimes(1);
  });

  it("sends a pending change when the panel closes before the debounce fires", async () => {
    const { unmount } = renderWithClient(<FuellingPlanPanel entry={makeEntry()} />);

    fireEvent.change(screen.getByTestId("fuelling-plan-time"), { target: { value: "07:30" } });
    unmount();

    await waitFor(() =>
      expect(api.plans.updateDayWithoutPlan).toHaveBeenCalledWith("day-1", {
        plannedTimeOfDayMin: 450,
      }),
    );
  });

  // CL40 (CODEBASE_ANALYSIS_2026-10-03): the drafts were seeded on mount only,
  // so a sheet re-targeted while open showed the first session's values and a
  // stepper tap PATCHed the new day with a value worked out from them.
  it("re-seeds from the new session when an open sheet is re-targeted", async () => {
    const user = userEvent.setup();
    const first = makeEntry({ expectedDurationMin: 60, expectedRpe: 7 });
    const second = makeEntry({ id: "entry-2", planDayId: "day-2", expectedDurationMin: 90, expectedRpe: 5 });
    renderWithClient(<RetargetedPanel first={first} second={second} />);

    await user.click(screen.getByTestId("retarget"));

    const adjust = screen.getByTestId("fuelling-plan-adjust");
    expect(adjust).toHaveTextContent("Adjust session estimate · 90 min · RPE 5");
    await user.click(adjust);
    expect(screen.getByTestId("fuelling-plan-duration")).toHaveValue(90);

    await user.click(screen.getByTestId("fuelling-plan-duration-increment"));
    await waitFor(() =>
      expect(api.plans.updateDayWithoutPlan).toHaveBeenCalledWith("day-2", { expectedDurationMin: 95 }),
    );
    expect(api.plans.updateDayWithoutPlan).toHaveBeenCalledTimes(1);
  });

  it("sends a change still waiting to the session it was made on when the sheet is re-targeted", async () => {
    const first = makeEntry();
    const second = makeEntry({ id: "entry-2", planDayId: "day-2" });
    renderWithClient(<RetargetedPanel first={first} second={second} />);

    fireEvent.change(screen.getByTestId("fuelling-plan-time"), { target: { value: "07:30" } });
    fireEvent.click(screen.getByTestId("retarget"));

    await waitFor(() =>
      expect(api.plans.updateDayWithoutPlan).toHaveBeenCalledWith("day-1", { plannedTimeOfDayMin: 450 }),
    );
    expect(api.plans.updateDayWithoutPlan).not.toHaveBeenCalledWith("day-2", expect.anything());
    // The new session's time input starts from its own (unset) start time.
    expect(screen.getByTestId("fuelling-plan-time")).toHaveValue("");
  });

  // CL19 (CODEBASE_ANALYSIS_2026-10-03): a day with no log takes its meal
  // targets from the planned session's expected duration, RPE and start time,
  // so the day summary showed the old targets for its staleTime. The Timeline
  // chips show the same periodised target. Session fuelling and the Fuelling
  // block read logged workouts only.
  it("refreshes the day summaries and the chips, and no other fuelling read, when it saves", async () => {
    const user = userEvent.setup();
    const day = ["/api/v1/nutrition/summary", "2026-09-15"];
    const chips = ["/api/v1/nutrition/summary-range", "2026-09-09", "2026-09-15"];
    const others = [
      ["/api/v1/nutrition/session-fuelling", "w1"],
      ["/api/v1/nutrition/block", "2026-08-17", "2026-09-15"],
    ];
    queryClient.clear();
    for (const key of [day, chips, ...others]) queryClient.setQueryData(key, {});
    renderWithClient(<FuellingPlanPanel entry={makeEntry({ expectedDurationMin: 60 })} />);

    await user.click(screen.getByTestId("fuelling-plan-adjust"));
    await user.click(screen.getByTestId("button-rpe-8"));

    await waitFor(() => {
      expect(queryClient.getQueryState(day)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(chips)?.isInvalidated).toBe(true);
    for (const key of others) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
  });
});
