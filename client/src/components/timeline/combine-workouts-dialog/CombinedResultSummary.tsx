import { Clock, Flame } from "lucide-react";

import { Label } from "@/components/ui/label";

export function CombinedResultSummary({
  duration,
  calories,
  addedUp,
}: {
  readonly duration: number;
  readonly calories: number;
  readonly addedUp: boolean;
}) {
  if (duration <= 0 && calories <= 0) return null;
  return (
    <div className="rounded-md border p-4 bg-muted/30">
      <Label className="text-sm font-medium">
        Combined result ({addedUp ? "added up" : "counted once"})
      </Label>
      <div className="mt-2 flex flex-wrap gap-4 text-sm">
        {duration > 0 && (
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <Clock className="h-4 w-4" aria-hidden="true" />
            <span>{duration} min</span>
          </div>
        )}
        {calories > 0 && (
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <Flame className="h-4 w-4" aria-hidden="true" />
            <span>{calories} cal</span>
          </div>
        )}
      </div>
    </div>
  );
}
