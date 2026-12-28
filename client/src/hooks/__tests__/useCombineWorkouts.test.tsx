import type { TimelineEntry } from "@shared/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach,beforeEach, describe, expect, it, vi } from "vitest";

import * as toastHook from "@/hooks/use-toast";
import * as queryClientLib from "@/lib/queryClient";

import { useCombineWorkouts } from "../useCombineWorkouts";

vi.mock("@/lib/queryClient", () => ({
  queryClient: { invalidateQueries: vi.fn().mockResolvedValue(undefined) },
  apiRequest: vi.fn(),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: vi.fn() }));

function createMockEntry(id: string, date: string, type: "planned" | "completed" = "planned", props: Partial<TimelineEntry> = {}): TimelineEntry {
  return {
    id, date, type, status: type,
    focus: "Focus", mainWorkout: "Main", accessory: null, notes: null,
    ...props,
  } as TimelineEntry;
}

describe("useCombineWorkouts", () => {
  let queryClient: QueryClient;
  const mockToast = vi.fn();

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(queryClientLib.queryClient.invalidateQueries).mockClear().mockResolvedValue(undefined);
    vi.mocked(toastHook.useToast).mockReturnValue({ toast: mockToast } as unknown as ReturnType<typeof toastHook.useToast>);
    vi.mocked(queryClientLib.apiRequest).mockResolvedValue(
      new Response(JSON.stringify({ id: "new" })),
    );
  });
  afterEach(() => { vi.clearAllMocks(); });

  const wrapper = ({ children }: { children: React.ReactNode }) => (<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>);

  const expectState = (res: Record<string, unknown>, entry1: unknown, entry2: unknown, dialog: boolean) => {
    expect(res.combiningEntry).toEqual(entry1);
    expect(res.combineSecondEntry).toEqual(entry2);
    expect(res.showCombineDialog).toBe(dialog);
  };

  it("handles initial state and reset correctly", () => {
    const { result } = renderHook(() => useCombineWorkouts(), { wrapper });
    expectState(result.current, null, null, false);
  });

  describe("handleCombine selections", () => {
    // Only logged workouts can be combined (A3): the server deletes sources by log id.
    const entry1 = createMockEntry("e1", "2024-05-01", "completed", { workoutLogId: "log-1" });
    const entryDiffDate = createMockEntry("e2", "2024-05-02", "completed", { workoutLogId: "log-2" });
    const entry2 = createMockEntry("e3", "2024-05-01", "completed", { workoutLogId: "log-3" });
    const plannedSameDay = createMockEntry("e4", "2024-05-01", "planned", { planDayId: "plan-4" });

    it.each([
      [entry1, true, null, "Combine cancelled", null, false], // Same entry cancels
      [entryDiffDate, false, null, "Can only combine workouts on the same day", null, false], // Diff date errors
      [entry2, false, entry2, "", entry1, true], // Valid second entry
      [plannedSameDay, false, null, "Only logged workouts can be combined", entry1, false], // Not logged: keeps waiting
    ])("combines sequences %s -> expects %s", (testEntry, isSameEntry, expectComb2, expectedToastTitle, expectComb1, expectDialog) => {
      const { result } = renderHook(() => useCombineWorkouts(), { wrapper });

      // Step 1: initial selection. Should set state.
      act(() => { result.current.handleCombine(entry1); });
      expectState(result.current, entry1, null, false);
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Select another workout to combine with" }));
      mockToast.mockClear();

      // Step 2: secondary action (what we are actually testing parameterized)
      act(() => { result.current.handleCombine(testEntry); });

      if (expectedToastTitle) {
        expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: expectedToastTitle }));
      }
      expectState(result.current, expectComb1, expectComb2, expectDialog);
    });

    it("refuses to start combine mode from a workout that is not logged", () => {
      const { result } = renderHook(() => useCombineWorkouts(), { wrapper });

      act(() => { result.current.handleCombine(plannedSameDay); });

      expectState(result.current, null, null, false);
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Only logged workouts can be combined" }));
    });
  });

  describe("handleConfirmCombine flows", () => {
    const combinedWorkout = { date: "2024-05-01", focus: "Combined", mainWorkout: "Details", notes: "Notes" };
    const eLog = createMockEntry("e1", "2024-05-01", "planned", { workoutLogId: "log-1" });
    const ePlan = createMockEntry("e2", "2024-05-01", "planned", { planDayId: "plan-1" });

    it("does nothing if combining entries are not set", () => {
      const { result } = renderHook(() => useCombineWorkouts(), { wrapper });
      act(() => { result.current.handleConfirmCombine(combinedWorkout); });
      expect(queryClientLib.apiRequest).not.toHaveBeenCalled();
    });

    it.each([
      [true, "Workouts combined!"],
      [false, "Failed to combine workouts"]
    ])("executes mutation (success: %s)", async (isSuccess, expectedToast) => {
      if (!isSuccess) vi.mocked(queryClientLib.apiRequest).mockRejectedValueOnce(new Error("API Error"));

      const { result } = renderHook(() => useCombineWorkouts(), { wrapper });
      act(() => {
        result.current.setCombiningEntry(eLog);
        result.current.setCombineSecondEntry(ePlan);
        result.current.setShowCombineDialog(true);
      });

      act(() => { result.current.handleConfirmCombine(combinedWorkout); });

      await waitFor(() => {
        expectState(result.current, null, null, false);
        expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: expectedToast }));
      });

      if (isSuccess) {
        expect(queryClientLib.apiRequest).toHaveBeenCalledWith("POST", "/api/v1/workouts/combine", {
          newWorkout: combinedWorkout,
          deleteWorkoutIds: ["log-1"],
          skipPlanDayIds: ["plan-1"],
        }, expect.any(AbortSignal));
        // Combine must invalidate: timeline + workouts (the combined row appears
        // there) *and* personalRecords + exerciseAnalytics + trainingOverview
        // (the re-parented exercise sets feed those derived views). Guards against a
        // regression of the analytics-staleness gap flagged on PR #796.
        expect(queryClientLib.queryClient.invalidateQueries).toHaveBeenCalledTimes(7);
        expect(queryClientLib.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["/api/v1/timeline"] });
        expect(queryClientLib.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["/api/v1/workouts"] });
        expect(queryClientLib.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["/api/v1/personal-records"] });
        expect(queryClientLib.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["/api/v1/exercise-analytics"] });
        expect(queryClientLib.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["/api/v1/training-overview"] });
        // CL43: the "Last time" history still names the sources' ids.
        expect(queryClientLib.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["/api/v1/exercises"] });
        // CL50: a device-imported source lands in the recycle bin.
        expect(queryClientLib.queryClient.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["/api/v1/recycle-bin"] });
      }
    });

    it("says when the two record one session", async () => {
      const second = createMockEntry("e2", "2024-05-01", "completed", { workoutLogId: "log-2" });
      const { result } = renderHook(() => useCombineWorkouts(), { wrapper });
      act(() => {
        result.current.setCombiningEntry(eLog);
        result.current.setCombineSecondEntry(second);
      });

      act(() => { result.current.handleConfirmCombine(combinedWorkout, true); });

      await waitFor(() => {
        expect(queryClientLib.apiRequest).toHaveBeenCalledWith(
          "POST",
          "/api/v1/workouts/combine",
          expect.objectContaining({ deleteWorkoutIds: ["log-1", "log-2"], sameSession: true }),
          expect.any(AbortSignal),
        );
      });
    });

    it("hands a logged source's plan day to the merged workout instead of skipping it (A3)", async () => {
      const planLinkedLog = createMockEntry("e1", "2024-05-01", "completed", { workoutLogId: "log-1", planDayId: "plan-1" });
      const stravaImport = createMockEntry("e2", "2024-05-01", "completed", { workoutLogId: "log-2" });
      const { result } = renderHook(() => useCombineWorkouts(), { wrapper });
      act(() => {
        result.current.setCombiningEntry(stravaImport);
        result.current.setCombineSecondEntry(planLinkedLog);
      });

      act(() => { result.current.handleConfirmCombine(combinedWorkout); });

      await waitFor(() => {
        expect(queryClientLib.apiRequest).toHaveBeenCalledWith("POST", "/api/v1/workouts/combine", {
          newWorkout: { ...combinedWorkout, planDayId: "plan-1" },
          deleteWorkoutIds: ["log-2", "log-1"],
          skipPlanDayIds: undefined,
        }, expect.any(AbortSignal));
      });
    });
  });
});
