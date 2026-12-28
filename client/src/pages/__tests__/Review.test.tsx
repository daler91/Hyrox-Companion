import type { WeeklyReview } from "@shared/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import Review from "../Review";

const mocks = vi.hoisted(() => ({
  getWeeklyReview: vi.fn(),
  setWeeklyReviewIntent: vi.fn(),
  setWeek: vi.fn(),
  week: "2026-06-08",
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      analytics: {
        ...actual.api.analytics,
        getWeeklyReview: mocks.getWeeklyReview,
        setWeeklyReviewIntent: mocks.setWeeklyReviewIntent,
      },
    },
  };
});

vi.mock("@/hooks/useUrlQueryState", () => ({
  useUrlQueryState: () => [mocks.week, mocks.setWeek],
}));

function review(overrides: Partial<WeeklyReview> = {}): WeeklyReview {
  return {
    weekStart: "2026-06-08",
    weekEnd: "2026-06-14",
    timezone: "UTC",
    isCurrentWeek: false,
    weeklyGoal: 4,
    hasPlan: true,
    current: {
      sessionsLogged: 3,
      sessionsPlanned: 4,
      plannedCompleted: 3,
      missed: 1,
      skipped: 0,
      outstanding: 0,
      excused: 0,
      letGo: 0,
      totalDurationMin: 180,
      avgRpe: 7,
    },
    previous: {
      sessionsLogged: 2,
      sessionsPlanned: 4,
      plannedCompleted: 2,
      missed: 2,
      skipped: 0,
      outstanding: 0,
      excused: 0,
      letGo: 0,
      totalDurationMin: 120,
      avgRpe: 6,
    },
    deltas: { sessionsLogged: 1, totalDurationMin: 60, avgRpe: 1 },
    sessions: [],
    plannedDays: [],
    personalRecords: [],
    annotations: [],
    intent: null,
    previousIntent: null,
    ...overrides,
  };
}

function session(overrides: Partial<WeeklyReview["sessions"][number]> = {}) {
  return {
    workoutLogId: "wl-1",
    date: "2026-06-09",
    focus: "Threshold Intervals",
    durationMin: 60,
    rpe: 7,
    source: "manual",
    planDayId: "pd-1",
    compliancePct: 92,
    matchedSetCount: 11,
    addedSetCount: 0,
    removedSetCount: 0,
    ...overrides,
  };
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <Review />
    </QueryClientProvider>,
  );
}

describe("Review page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.week = "2026-06-08";
    mocks.getWeeklyReview.mockResolvedValue(review());
    mocks.setWeeklyReviewIntent.mockResolvedValue({
      weekStart: "2026-06-08",
      intent: "three runs",
    });
  });

  it("does not call a longest plank the fastest", async () => {
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        personalRecords: [
          {
            exerciseName: "plank",
            customLabel: null,
            category: "conditioning",
            metric: "bestTime",
            value: 3,
            date: "2026-06-09",
            workoutLogId: "wl-1",
          },
        ],
      }),
    );
    renderPage();

    const records = await screen.findByTestId("weekly-review-prs");
    expect(records).toHaveTextContent("Best time");
    expect(records).not.toHaveTextContent("Fastest");
  });

  it("shows the week it renders, not the week that was requested", async () => {
    // The server resolves the week in the athlete's stored timezone, which can
    // differ from the browser's by a day.
    mocks.getWeeklyReview.mockResolvedValue(
      review({ weekStart: "2026-06-01", weekEnd: "2026-06-07" }),
    );
    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId("weekly-review-range")).toHaveTextContent("Jun 1–7, 2026");
    });
  });

  it("reports sessions and plan adherence as two numbers", async () => {
    renderPage();

    await waitFor(() => expect(screen.getByTestId("weekly-review-sessions")).toBeInTheDocument());
    expect(screen.getByTestId("weekly-review-sessions")).toHaveTextContent("3");
    expect(screen.getByTestId("weekly-review-adherence")).toHaveTextContent("3/4");
  });

  it("never implies over-100% adherence when the athlete trains off plan", async () => {
    // Four logged, one planned: as a single rate this would read 400%.
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        current: {
          sessionsLogged: 4,
          sessionsPlanned: 1,
          plannedCompleted: 1,
          missed: 0,
          skipped: 0,
          outstanding: 0,
          excused: 0,
          letGo: 0,
          totalDurationMin: 240,
          avgRpe: 6,
        },
      }),
    );
    renderPage();

    await waitFor(() => expect(screen.getByTestId("weekly-review-adherence")).toBeInTheDocument());
    expect(screen.getByTestId("weekly-review-sessions")).toHaveTextContent("4");
    expect(screen.getByTestId("weekly-review-adherence")).toHaveTextContent("1/1");
  });

  it("hides the adherence tile for an athlete with no plan", async () => {
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        hasPlan: false,
        current: {
          sessionsLogged: 2,
          sessionsPlanned: 0,
          plannedCompleted: 0,
          missed: 0,
          skipped: 0,
          outstanding: 0,
          excused: 0,
          letGo: 0,
          totalDurationMin: 90,
          avgRpe: 6,
        },
      }),
    );
    renderPage();

    await waitFor(() => expect(screen.getByTestId("weekly-review-sessions")).toBeInTheDocument());
    // "0 of 0" would be a verdict on a plan they never had.
    expect(screen.queryByTestId("weekly-review-adherence")).not.toBeInTheDocument();
  });

  it("leads with context when the week sits inside an injury", async () => {
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        annotations: [
          {
            id: "a1",
            type: "injury",
            startDate: "2026-05-25",
            endDate: "2026-06-20",
            note: "Achilles",
          },
        ],
        plannedDays: [
          {
            planDayId: "pd-9",
            date: "2026-06-10",
            focus: "Long Run",
            status: "missed",
            skipReason: null,
            priority: "key",
            recovery: null,
            planName: "Plan",
            excused: false,
          },
        ],
      }),
    );
    renderPage();

    await waitFor(() =>
      expect(screen.getByTestId("weekly-review-annotations")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("weekly-review-annotations")).toHaveTextContent("Achilles");
    expect(screen.getByText(/aren't a shortfall/i)).toBeInTheDocument();
  });

  it("reads an excused day as 'Not counted', never 'Missed'", async () => {
    // Same wording as the timeline's badge for the same day — the two surfaces
    // share the rule (isExcusedFromMissed) and must tell the same story.
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        current: {
          sessionsLogged: 1,
          sessionsPlanned: 3,
          plannedCompleted: 1,
          missed: 0,
          skipped: 0,
          outstanding: 0,
          excused: 2,
          letGo: 0,
          totalDurationMin: 60,
          avgRpe: 6,
        },
        plannedDays: [
          {
            planDayId: "pd-e",
            date: "2026-06-10",
            focus: "Long Run",
            status: "missed",
            skipReason: null,
            priority: "key",
            recovery: null,
            planName: "Plan",
            excused: true,
          },
        ],
      }),
    );
    renderPage();

    await waitFor(() =>
      expect(screen.getByTestId("weekly-review-excused-pd-e")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("weekly-review-excused-pd-e")).toHaveTextContent("Not counted");
    expect(screen.getByTestId("weekly-review-planned-pd-e")).not.toHaveTextContent("Missed");
    // The adherence tile splits them out rather than folding them into missed.
    expect(screen.getByTestId("weekly-review-adherence")).toHaveTextContent("2 not counted");
  });

  it("counts a let-go day on its own in the plan tile, never as missed", async () => {
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        current: {
          sessionsLogged: 2,
          sessionsPlanned: 4,
          plannedCompleted: 2,
          missed: 1,
          skipped: 0,
          outstanding: 0,
          excused: 0,
          letGo: 1,
          totalDurationMin: 90,
          avgRpe: 6,
        },
      }),
    );
    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId("weekly-review-adherence")).toBeInTheDocument();
    });
    expect(screen.getByTestId("weekly-review-adherence")).toHaveTextContent("1 missed · 1 let go");
  });

  it("names the skip reason next to what did not happen", async () => {
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        plannedDays: [
          {
            planDayId: "pd-2",
            date: "2026-06-11",
            focus: "Sled Push",
            status: "skipped",
            skipReason: "injured",
            priority: "supporting",
            recovery: null,
            planName: "Plan",
            excused: false,
          },
        ],
      }),
    );
    renderPage();

    await waitFor(() =>
      expect(screen.getByTestId("weekly-review-planned-pd-2")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("weekly-review-skip-reason-pd-2")).toHaveTextContent("Injured");
  });

  it("reads a missed session the athlete let go as the decision it was, and marks key sessions", async () => {
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        plannedDays: [
          {
            planDayId: "pd-lg",
            date: "2026-06-09",
            focus: "Threshold run",
            status: "missed",
            skipReason: null,
            priority: "key",
            recovery: "let_go",
            planName: "Plan",
            excused: false,
          },
          {
            planDayId: "pd-m",
            date: "2026-06-10",
            focus: "Strength",
            status: "missed",
            skipReason: null,
            priority: "supporting",
            recovery: null,
            planName: "Plan",
            excused: false,
          },
        ],
      }),
    );
    renderPage();

    await waitFor(() =>
      expect(screen.getByTestId("weekly-review-planned-pd-lg")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("weekly-review-status-pd-lg")).toHaveTextContent("Let go");
    expect(screen.getByTestId("weekly-review-key-pd-lg")).toHaveTextContent("Key");
    expect(screen.getByTestId("weekly-review-status-pd-m")).toHaveTextContent("Missed");
    expect(screen.queryByTestId("weekly-review-key-pd-m")).toBeNull();
  });

  it("shows what the athlete added and dropped, not just the compliance number", async () => {
    mocks.getWeeklyReview.mockResolvedValue(
      review({ sessions: [session({ addedSetCount: 2, removedSetCount: 1, compliancePct: 71 })] }),
    );
    renderPage();

    await waitFor(() =>
      expect(screen.getByTestId("weekly-review-session-wl-1")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("weekly-review-session-changes-wl-1")).toHaveTextContent(
      "+2 / −1 sets",
    );
  });

  it("marks whether each run did its job, and sums the week in one line", async () => {
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        sessions: [
          session({
            grade: {
              intent: "threshold",
              purpose: "threshold",
              verdict: "drifted_harder",
              confidence: "high",
              headline: "Drifted harder than threshold",
              streamStatus: "ok",
            },
          }),
          session({ workoutLogId: "wl-2", planDayId: null, grade: null }),
        ],
        gradeSummary: { graded: 3, onTarget: 2, driftedHarder: 1, easyTooHard: 0 },
      }),
    );
    renderPage();

    await waitFor(() => {
      expect(screen.getByTestId("weekly-review-session-wl-1")).toBeInTheDocument();
    });
    const chip = screen.getByTestId("weekly-review-session-grade-wl-1");
    expect(chip).toHaveTextContent("Drifted harder");
    expect(chip).toHaveAttribute("tabindex", "0");
    expect(screen.queryByTestId("weekly-review-session-grade-wl-2")).toBeNull();
    expect(screen.getByTestId("weekly-review-grade-summary")).toHaveTextContent(
      "Runs that did their job: 2 of 3 · 1 threshold run drifted harder",
    );
  });

  it("reads as a starting point, not a report card, on an empty week", async () => {
    mocks.getWeeklyReview.mockResolvedValue(
      review({
        hasPlan: false,
        current: {
          sessionsLogged: 0,
          sessionsPlanned: 0,
          plannedCompleted: 0,
          missed: 0,
          skipped: 0,
          outstanding: 0,
          excused: 0,
          letGo: 0,
          totalDurationMin: 0,
          avgRpe: null,
        },
        previous: {
          sessionsLogged: 0,
          sessionsPlanned: 0,
          plannedCompleted: 0,
          missed: 0,
          skipped: 0,
          outstanding: 0,
          excused: 0,
          letGo: 0,
          totalDurationMin: 0,
          avgRpe: null,
        },
        deltas: { sessionsLogged: 0, totalDurationMin: 0, avgRpe: null },
      }),
    );
    renderPage();

    await waitFor(() => expect(screen.getByTestId("weekly-review-empty")).toBeInTheDocument());
    expect(screen.queryByTestId("weekly-review-adherence")).not.toBeInTheDocument();
    expect(screen.getByTestId("weekly-review-rpe")).toHaveTextContent("—");
  });

  it("frames the in-progress week as unfinished", async () => {
    mocks.getWeeklyReview.mockResolvedValue(review({ isCurrentWeek: true }));
    renderPage();

    await waitFor(() =>
      expect(screen.getByTestId("weekly-review-in-progress")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("weekly-review-sessions")).toHaveTextContent("Sessions so far");
    // Nothing to review in a week that has not started.
    expect(screen.getByTestId("weekly-review-next")).toHaveAttribute("aria-disabled", "true");
  });

  // Tech debt #58: a week still running was compared with the whole of last
  // week, so its growing totals read as a drop (spec §6.5).
  it("shows no session or time delta while the week is running, and keeps the RPE one", async () => {
    mocks.getWeeklyReview.mockResolvedValue(review({ isCurrentWeek: true }));
    renderPage();

    await waitFor(() => expect(screen.getByTestId("weekly-review-sessions")).toBeInTheDocument());
    expect(screen.getByTestId("weekly-review-sessions").querySelector("[data-testid$='-sessions']")).toBeNull();
    expect(screen.getByTestId("weekly-review-duration").querySelector("[data-testid$='-duration']")).toBeNull();
    expect(screen.getByTestId("delta-up-rpe")).toBeInTheDocument();
  });

  it("shows the session and time deltas for a finished week", async () => {
    mocks.getWeeklyReview.mockResolvedValue(review({ isCurrentWeek: false }));
    renderPage();

    await waitFor(() => expect(screen.getByTestId("delta-up-sessions")).toBeInTheDocument());
    expect(screen.getByTestId("delta-up-duration")).toBeInTheDocument();
  });

  it("pages back a week from the week the server resolved", async () => {
    const user = userEvent.setup();
    mocks.getWeeklyReview.mockResolvedValue(
      review({ weekStart: "2026-06-01", weekEnd: "2026-06-07" }),
    );
    renderPage();

    await waitFor(() => expect(screen.getByTestId("weekly-review")).toBeInTheDocument());
    await user.click(screen.getByTestId("weekly-review-prev"));

    // Stepping from the requested "2026-06-08" would have skipped a week.
    expect(mocks.setWeek).toHaveBeenCalledWith("2026-05-25");
  });

  it("pages forward a week from the week the server resolved", async () => {
    const user = userEvent.setup();
    mocks.getWeeklyReview.mockResolvedValue(
      review({ weekStart: "2026-06-01", weekEnd: "2026-06-07", isCurrentWeek: false }),
    );
    renderPage();

    await waitFor(() => expect(screen.getByTestId("weekly-review")).toBeInTheDocument());
    await user.click(screen.getByTestId("weekly-review-next"));

    expect(mocks.setWeek).toHaveBeenCalledWith("2026-06-08");
  });

  it("offers a retry when the week fails to load", async () => {
    mocks.getWeeklyReview.mockRejectedValue(new Error("boom"));
    renderPage();

    await waitFor(() => expect(screen.getByTestId("weekly-review-error")).toBeInTheDocument());
    expect(screen.getByTestId("weekly-review-error-retry")).toBeInTheDocument();
  });

  it("re-fetches the week when retry is clicked after a failed load", async () => {
    const user = userEvent.setup();
    mocks.getWeeklyReview.mockRejectedValueOnce(new Error("boom"));
    mocks.getWeeklyReview.mockResolvedValueOnce(review());
    renderPage();

    await waitFor(() => expect(screen.getByTestId("weekly-review-error")).toBeInTheDocument());
    await user.click(screen.getByTestId("weekly-review-error-retry"));

    await waitFor(() => expect(screen.getByTestId("weekly-review")).toBeInTheDocument());
    expect(mocks.getWeeklyReview).toHaveBeenCalledTimes(2);
  });

  describe("next week's intent", () => {
    it("shows last week's line back, without scoring the week against it", async () => {
      mocks.getWeeklyReview.mockResolvedValue(
        review({ previousIntent: "get the sled work in", intent: null }),
      );
      renderPage();

      await waitFor(() =>
        expect(screen.getByTestId("weekly-review-previous-intent")).toBeInTheDocument(),
      );
      expect(screen.getByTestId("weekly-review-previous-intent")).toHaveTextContent(
        "get the sled work in",
      );
      // Recall is the whole feature; there is no verdict on whether they did it.
      expect(screen.queryByText(/you (did|didn't|failed)/i)).not.toBeInTheDocument();
    });

    it("omits the callback entirely when there was no previous intent", async () => {
      renderPage();

      await waitFor(() => expect(screen.getByTestId("weekly-review-intent")).toBeInTheDocument());
      expect(screen.queryByTestId("weekly-review-previous-intent")).not.toBeInTheDocument();
    });

    it("saves what the athlete types", async () => {
      const user = userEvent.setup();
      renderPage();

      await waitFor(() =>
        expect(screen.getByTestId("weekly-review-intent-input")).toBeInTheDocument(),
      );
      await user.type(screen.getByTestId("weekly-review-intent-input"), "three runs");
      await user.click(screen.getByTestId("weekly-review-intent-save"));

      expect(mocks.setWeeklyReviewIntent).toHaveBeenCalledWith("2026-06-08", "three runs");
    });

    it("keeps Save inert until the line actually changes", async () => {
      const user = userEvent.setup();
      mocks.getWeeklyReview.mockResolvedValue(review({ intent: "three runs" }));
      renderPage();

      await waitFor(() =>
        expect(screen.getByTestId("weekly-review-intent-save")).toBeInTheDocument(),
      );
      expect(screen.getByTestId("weekly-review-intent-save")).toBeDisabled();

      await user.type(screen.getByTestId("weekly-review-intent-input"), " and a swim");
      expect(screen.getByTestId("weekly-review-intent-save")).toBeEnabled();
    });

    it("lets the athlete clear a saved intent", async () => {
      const user = userEvent.setup();
      mocks.getWeeklyReview.mockResolvedValue(review({ intent: "three runs" }));
      renderPage();

      await waitFor(() =>
        expect(screen.getByTestId("weekly-review-intent-input")).toBeInTheDocument(),
      );
      await user.clear(screen.getByTestId("weekly-review-intent-input"));
      // Emptying a saved line is a real edit, so Save has to stay live for it.
      await user.click(screen.getByTestId("weekly-review-intent-save"));

      expect(mocks.setWeeklyReviewIntent).toHaveBeenCalledWith("2026-06-08", null);
    });
  });
});
