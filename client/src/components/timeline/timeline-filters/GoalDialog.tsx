import { Loader2, Target } from "lucide-react";

import { Button } from "@/components/ui/button";
import { CharacterCount } from "@/components/ui/character-count";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

interface GoalDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly goalText: string;
  readonly setGoalText: (text: string) => void;
  readonly onSubmit: () => void;
  readonly isUpdatingGoal?: boolean;
}

export function GoalDialog({
  open,
  onOpenChange,
  goalText,
  setGoalText,
  onSubmit,
  isUpdatingGoal,
}: Readonly<GoalDialogProps>) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Target className="h-4 w-4" aria-hidden="true" />
            Plan Goal
          </DialogTitle>
          <DialogDescription className="sr-only">
            Set or update your training plan goal
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="plan-goal-input">What are you training towards?</Label>
          <Textarea
            id="plan-goal-input"
            value={goalText}
            onChange={(e) => setGoalText(e.target.value)}
            placeholder="e.g. complete hyrox in under 90 minutes, finish my first marathon sub-4h…"
            className="resize-none"
            maxLength={500}
            rows={3}
            aria-describedby="plan-goal-count"
            data-testid="input-plan-goal"
          />
          <CharacterCount id="plan-goal-count" value={goalText} max={500} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={onSubmit} disabled={isUpdatingGoal} data-testid="button-goal-submit">
            {isUpdatingGoal ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                Saving…
              </>
            ) : (
              "Save Goal"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
