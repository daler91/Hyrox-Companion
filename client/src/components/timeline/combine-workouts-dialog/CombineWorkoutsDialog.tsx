import { ArrowRight,Loader2 } from "lucide-react";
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
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";

import { CombinedResultSummary } from "./CombinedResultSummary";
import { CombineKindSelector } from "./CombineKindSelector";
import { combinedAmount, type CombineKind, defaultSource, initialKind } from "./combineModel";
import { FieldSelector } from "./FieldSelector";
import type { CombineWorkoutsDialogProps, FieldSource } from "./types";
import { WorkoutCard } from "./WorkoutCard";

/** A text field's choice; no source until the athlete picks one. */
interface FieldState {
  readonly source: FieldSource | null;
  readonly customValue: string;
}

const UNTOUCHED: FieldState = { source: null, customValue: "" };

const joinCombined = (
  source: FieldSource,
  val1: string | null | undefined,
  val2: string | null | undefined,
  customVal: string,
  separator: string,
): string => {
  switch (source) {
    case "entry1":
      return val1 || "";
    case "entry2":
      return val2 || "";
    case "both":
      return [val1, val2].filter(Boolean).join(separator);
    case "custom":
      return customVal;
    default:
      return "";
  }
};

export function CombineWorkoutsDialog({
  open,
  onOpenChange,
  entry1,
  entry2,
  onConfirm,
  isPending,
}: Readonly<CombineWorkoutsDialogProps>) {
  const [pickedKind, setPickedKind] = useState<CombineKind | null>(null);
  const [fields, setFields] = useState({
    focus: UNTOUCHED,
    mainWorkout: UNTOUCHED,
    notes: UNTOUCHED,
  });

  const updateField = (key: keyof typeof fields, changes: Partial<FieldState>) => {
    setFields((prev) => ({ ...prev, [key]: { ...prev[key], ...changes } }));
  };

  if (!entry1 || !entry2) return null;

  const kind = pickedKind ?? initialKind(entry1, entry2);
  const focusSource =
    fields.focus.source ?? defaultSource(kind, entry1, entry2, (entry) => entry.focus);
  const mainWorkoutSource =
    fields.mainWorkout.source ?? defaultSource(kind, entry1, entry2, (entry) => entry.mainWorkout);
  // Both sides' notes either way: a recording's name is not the athlete's note.
  const notesSource = fields.notes.source ?? "both";
  const duration = kind ? combinedAmount(kind, entry1, entry2, (entry) => entry.duration) : 0;
  const calories = kind ? combinedAmount(kind, entry1, entry2, (entry) => entry.calories) : 0;

  const handleConfirm = () => {
    onConfirm(
      {
        date: entry1.date,
        focus: joinCombined(focusSource, entry1.focus, entry2.focus, fields.focus.customValue, " + "),
        mainWorkout: joinCombined(
          mainWorkoutSource,
          entry1.mainWorkout,
          entry2.mainWorkout,
          fields.mainWorkout.customValue,
          "\n---\n",
        ),
        duration: duration || undefined,
        calories: calories || undefined,
        notes:
          joinCombined(notesSource, entry1.notes, entry2.notes, fields.notes.customValue, "\n\n") ||
          undefined,
      },
      kind === "sameSession",
    );
  };

  const resetState = () => {
    setPickedKind(null);
    setFields({ focus: UNTOUCHED, mainWorkout: UNTOUCHED, notes: UNTOUCHED });
  };

  const handleOpenChange = (newOpen: boolean) => {
    if (!newOpen) {
      resetState();
    }
    onOpenChange(newOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-4xl max-h-[90vh]">
        <DialogHeader>
          <DialogTitle>Combine Workouts</DialogTitle>
          <DialogDescription>
            Say what the two workouts are, then choose what to keep from each.
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-[65vh] pr-4">
          <div className="space-y-6">
            {/* Side-by-side workout comparison */}
            <div className="grid grid-cols-2 gap-4">
              <WorkoutCard
                label="Workout 1"
                entry={entry1}
                variant="primary"
              />
              <WorkoutCard
                label="Workout 2"
                entry={entry2}
                variant="secondary"
              />
            </div>

            <CombineKindSelector kind={kind} onChange={setPickedKind} />

            <CombinedResultSummary
              duration={duration}
              calories={calories}
              addedUp={kind === "parts"}
            />

            {/* Field selection */}
            <div className="space-y-4">
              <Label className="text-base font-semibold">Choose what to keep for each field</Label>
              {[
                { key: "focus" as const, label: "Focus", val1: entry1.focus, val2: entry2.focus, source: focusSource },
                { key: "mainWorkout" as const, label: "Main Workout", val1: entry1.mainWorkout, val2: entry2.mainWorkout, source: mainWorkoutSource, isTextArea: true },
                { key: "notes" as const, label: "Notes", val1: entry1.notes, val2: entry2.notes, source: notesSource, isTextArea: true }
              ].map(f => (
                <FieldSelector
                  key={f.key}
                  label={f.label}
                  entry1Value={f.val1}
                  entry2Value={f.val2}
                  source={f.source}
                  onSourceChange={(source) => updateField(f.key, { source })}
                  customValue={fields[f.key].customValue}
                  onCustomChange={(customValue) => updateField(f.key, { customValue })}
                  isTextArea={f.isTextArea}
                />
              ))}
            </div>
          </div>
        </ScrollArea>

        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            onClick={() => handleOpenChange(false)}
            disabled={isPending}
            data-testid="button-cancel-combine"
          >
            Cancel
          </Button>
          <Button
            onClick={handleConfirm}
            disabled={isPending || !kind}
            data-testid="button-confirm-combine"
          >
            {isPending ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                Combining...
              </>
            ) : (
              <>
                Combine Workouts
                <ArrowRight className="h-4 w-4 ml-2" aria-hidden="true" />
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
