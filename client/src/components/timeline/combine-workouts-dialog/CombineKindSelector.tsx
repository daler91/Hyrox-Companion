import { useId } from "react";

import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

import type { CombineKind } from "./combineModel";

const KINDS: readonly { value: CombineKind; label: string; hint: string }[] = [
  {
    value: "parts",
    label: "Two parts of one workout",
    hint: "Time and calories add up, and the sets of both are kept.",
  },
  {
    value: "sameSession",
    label: "The same session, recorded twice",
    hint: "Time and calories count once, and the sets you logged are kept.",
  },
];

/** Asks what the two workouts are to each other, which decides whether they add up. */
export function CombineKindSelector({
  kind,
  onChange,
}: {
  readonly kind: CombineKind | null;
  readonly onChange: (kind: CombineKind) => void;
}) {
  const id = useId();
  return (
    <div className="rounded-md border p-3 space-y-3">
      <Label id={id} className="block text-base font-semibold">
        What are these two workouts?
      </Label>
      <RadioGroup
        aria-labelledby={id}
        value={kind ?? ""}
        onValueChange={(value) => {
          onChange(value as CombineKind);
        }}
        className="gap-3"
      >
        {KINDS.map(({ value, label, hint }) => (
          <div key={value} className="flex items-start gap-2">
            <RadioGroupItem
              value={value}
              id={`${id}-${value}`}
              aria-describedby={`${id}-${value}-hint`}
              className="mt-1"
            />
            <div>
              <Label htmlFor={`${id}-${value}`} className="font-normal cursor-pointer text-sm">
                {label}
              </Label>
              <p id={`${id}-${value}-hint`} className="text-xs text-muted-foreground">
                {hint}
              </p>
            </div>
          </div>
        ))}
      </RadioGroup>
    </div>
  );
}
