import type { StructureBlockInput } from "@shared/schema";
import type { UnitPreferences } from "@shared/unitConversion";
import { useMutation } from "@tanstack/react-query";

import type { useToast } from "@/hooks/use-toast";
import { api } from "@/lib/api";
import { getTodayString } from "@/lib/dateUtils";
import { exerciseSetsToStructured } from "@/lib/exerciseUtils";
import type { StructuredExercise } from "@/lib/structuredExercise";

interface UseDuplicateLastWorkoutOptions {
  readonly setDate: (value: string) => void;
  readonly setRpe: (value: number | null) => void;
  readonly setDurationMinutes: (value: string) => void;
  readonly setDistance: (value: string) => void;
  readonly setAvgHeartrate: (value: string) => void;
  readonly setMaxHeartrate: (value: string) => void;
  readonly setTitle: (value: string) => void;
  readonly setNotes: (value: string) => void;
  readonly setFreeText: (value: string) => void;
  readonly setPlanId: (value: string | null) => void;
  readonly setPlanDayId: (value: string | null) => void;
  readonly setOffPlan: (value: boolean) => void;
  readonly resetEditor: (
    blocks: string[],
    data: Record<string, StructuredExercise>,
    textMode: boolean,
    structureBlocks?: StructureBlockInput[],
  ) => void;
  readonly toast: ReturnType<typeof useToast>["toast"];
  /** The draft has no unit stamp, so copied rows are converted to this first (D2). */
  readonly unitPreferences?: UnitPreferences;
}

export function useDuplicateLastWorkout({
  setDate,
  setRpe,
  setDurationMinutes,
  setDistance,
  setAvgHeartrate,
  setMaxHeartrate,
  setTitle,
  setNotes,
  setFreeText,
  setPlanId,
  setPlanDayId,
  setOffPlan,
  resetEditor,
  toast,
  unitPreferences,
}: UseDuplicateLastWorkoutOptions) {
  const duplicateLastMutation = useMutation({
    mutationFn: () => api.workouts.latest(),
    onSuccess: (latest) => {
      setDate(getTodayString());
      setRpe(null);
      setDurationMinutes("");
      // Distance/HR are per-session measurements (like RPE and duration), so
      // clear them rather than carrying yesterday's numbers into today's copy.
      setDistance("");
      setAvgHeartrate("");
      setMaxHeartrate("");
      // The server stores the user-facing title in `focus`; the form's
      // "title" input binds to the same field on save.
      setTitle(latest.focus ?? "");
      setNotes(latest.notes ?? "");
      setPlanId(null);
      setPlanDayId(null);
      setOffPlan(false);

      const structureBlocks = Array.isArray(latest.structureBlocks) ? latest.structureBlocks : [];
      const hasStructureBlocks = structureBlocks.length > 0;
      const hasStructuredExercises = latest.exerciseSets && latest.exerciseSets.length > 0;
      if (hasStructuredExercises || hasStructureBlocks) {
        const { names, data } = exerciseSetsToStructured(latest.exerciseSets, { unitPreferences });
        resetEditor(names, data, false, structureBlocks);
        // Preserve text when structure-only records have no row sets yet;
        // otherwise duplicate can land in an empty, unsaveable state.
        setFreeText(hasStructuredExercises ? "" : (latest.mainWorkout ?? ""));
      } else {
        // Older entries / imports / pure free-text logs fall back to the
        // raw main-workout text in the text-mode editor.
        resetEditor([], {}, true, []);
        setFreeText(latest.mainWorkout ?? "");
      }

      toast({
        title: "Duplicated last workout",
        description: `${latest.focus ?? "Workout"} - date reset to today`,
      });
    },
    onError: (err: unknown) => {
      const isNotFound = err instanceof Error && /not found|404/i.test(err.message);
      toast({
        title: isNotFound ? "No previous workout" : "Couldn't duplicate workout",
        description: isNotFound
          ? "Log your first workout to enable quick duplication."
          : "Please try again.",
        variant: "destructive",
      });
    },
  });

  return {
    handleDuplicateLast: () => duplicateLastMutation.mutate(),
    isDuplicating: duplicateLastMutation.isPending,
  };
}
