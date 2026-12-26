import {
  type BmrSex,
  calculateNutritionTarget,
  nextPeriodizationSettings,
  usesAssumedReference,
} from "@shared/nutritionTargets";
import type { NutritionTarget, TrainingOverview } from "@shared/schema";
import { useQuery } from "@tanstack/react-query";
import { Calculator, Loader2 } from "lucide-react";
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
import { Switch } from "@/components/ui/switch";
import { useSetTarget } from "@/hooks/useNutrition";
import { QUERY_KEYS, type UserPreferences } from "@/lib/api";

import { MacroTargetInputs, useMacroTargetForm } from "./macroTargetForm";

/** Profile fields required before a target can be auto-calculated. */
function canCalculateFromProfile(p: UserPreferences | undefined): p is UserPreferences {
  return (
    p?.bodyweightKg != null &&
    p?.heightCm != null &&
    p?.age != null &&
    p?.activityLevel != null &&
    p?.weightGoalDirection != null
  );
}

/** Onboarding's weekly rate for a lose/gain goal with none set (FuellingStep). */
const DEFAULT_GOAL_RATE_KG_PER_WEEK = 0.25;

/**
 * The weekly rate to calculate with, resolved as onboarding resolves it: none
 * for maintenance, else the saved rate, else onboarding's default. An unset
 * rate used to count as 0 kg/week, so a "lose" goal was handed maintenance
 * calories (2,656 kcal where onboarding gives about 2,381).
 * CL64 (CODEBASE_ANALYSIS_2026-10-03)
 */
function goalRateForCalculation(p: UserPreferences): number {
  if (p.weightGoalDirection === "maintain") return 0;
  const saved = p.weightGoalRateKgPerWeek;
  return saved != null && saved > 0 ? saved : DEFAULT_GOAL_RATE_KG_PER_WEEK;
}

function TargetsForm({
  current,
  onClose,
}: {
  readonly current: NutritionTarget | null;
  readonly onClose: () => void;
}) {
  const setTarget = useSetTarget();
  const { data: profile } = useQuery<UserPreferences>({ queryKey: QUERY_KEYS.preferences });
  // The athlete's typical daily load — the 28-day chronic EWMA — is what the
  // periodisation reference is supposed to be built from. The call below used
  // to hardcode 0, so every athlete got the same assumed 50 UTSS and most were
  // told to cut carbs on days they had trained (audit C6).
  const { data: overview } = useQuery<TrainingOverview>({
    queryKey: QUERY_KEYS.trainingOverview,
  });
  const { values, setValues, setField, parsed, valid } = useMacroTargetForm(current);
  const [periodize, setPeriodize] = useState<boolean>(current?.periodizationEnabled ?? false);
  // Adapt to PAST (recovery) + FUTURE (carb pre-load / taper / race week) training.
  // New targets get the full model by default; existing ones reflect their saved flags.
  const [adaptive, setAdaptive] = useState<boolean>(
    current == null ? true : (current.recoveryEnabled ?? false) || (current.phaseAware ?? false),
  );
  const [calcNote, setCalcNote] = useState<string | null>(null);

  const canCalculate = canCalculateFromProfile(profile);
  // Null rather than 0 when the overview has not loaded or the athlete has no
  // history: `defaultPeriodizationConfig` distinguishes "no data" from "no
  // load" and flags the placeholder it falls back to.
  const recentAvgDailyUtss = overview?.trainingLoad?.chronicAvg ?? null;
  const referenceIsAssumed =
    periodize && (recentAvgDailyUtss == null || recentAvgDailyUtss <= 0);
  // Saved before there was any history, and there is some now: this save calibrates it.
  const willCalibrate = periodize && !referenceIsAssumed && usesAssumedReference(current);

  const calculate = () => {
    if (!canCalculate) return;
    let sex: BmrSex = null;
    if (profile.gender === "male") sex = "male";
    else if (profile.gender === "female") sex = "female";
    const result = calculateNutritionTarget({
      bodyweightKg: profile.bodyweightKg!,
      heightCm: profile.heightCm!,
      ageYears: profile.age!,
      sex,
      activityLevel: profile.activityLevel!,
      goalDirection: profile.weightGoalDirection!,
      goalRateKgPerWeek: goalRateForCalculation(profile),
    });
    setValues({
      calories: String(result.calories),
      proteinG: String(result.proteinG),
      carbG: String(result.carbG),
      fatG: String(result.fatG),
    });
    setCalcNote(result.warning ?? result.explanation);
  };

  const submit = () => {
    if (!valid) return;
    // An existing calibration is preserved, re-based onto a changed carb
    // baseline rather than copied (CL33, CODEBASE_ANALYSIS_2026-10-03);
    // otherwise it is seeded from the defaults.
    const periodization = nextPeriodizationSettings(
      current,
      {
        carbG: parsed.carbG ?? null,
        periodize,
        recoveryEnabled: adaptive,
        phaseAware: adaptive,
      },
      recentAvgDailyUtss,
    );
    setTarget.mutate({ ...parsed, ...periodization }, { onSuccess: onClose });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Set nutrition targets</DialogTitle>
        <DialogDescription className="sr-only">
          Set your daily calorie and macro goals
        </DialogDescription>
      </DialogHeader>
      <p className="text-sm text-muted-foreground">
        Your daily goals. Leave a field blank to skip that goal; changes apply from today.
      </p>

      <div className="space-y-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={calculate}
          disabled={!canCalculate}
          data-testid="button-calculate-targets"
        >
          <Calculator className="h-4 w-4 mr-2" aria-hidden="true" />
          Calculate from profile
        </Button>
        {canCalculate && calcNote ? (
          <p className="text-xs text-muted-foreground" data-testid="text-calc-note">
            {calcNote}
          </p>
        ) : null}
        {!canCalculate && (
          <p className="text-xs text-muted-foreground">
            Add your bodyweight, height, age, activity level and weight goal in Settings to
            auto-calculate.
          </p>
        )}
      </div>

      <MacroTargetInputs values={values} onChange={setField} idPrefix="target" />

      <div className="flex items-center justify-between gap-4 rounded-md border p-3">
        <div className="space-y-0.5">
          <Label htmlFor="target-periodize" className="text-sm cursor-pointer">
            Scale carbs by training load
          </Label>
          <p className="text-xs text-muted-foreground">
            Raise your carb target on hard days and lower it on rest days, based on each day's
            training. Protein and fat stay fixed.
          </p>
        </div>
        <Switch
          id="target-periodize"
          checked={periodize}
          onCheckedChange={setPeriodize}
          disabled={parsed.carbG == null}
          data-testid="switch-periodize"
          aria-label="Scale carbs by training load"
        />
      </div>

      {referenceIsAssumed && (
        <p
          className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground"
          data-testid="periodize-reference-assumed"
        >
          You have no logged training yet, so this starts from a typical daily load rather than
          your own. It will read as a normal training day until you have some history — log a few
          sessions, then save your targets here again to calibrate it.
        </p>
      )}
      {willCalibrate && (
        <p
          className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground"
          data-testid="periodize-will-calibrate"
        >
          Your carbs still scale from an assumed typical day. You have training logged now, so
          saving bases them on your own.
        </p>
      )}

      {periodize && (
        <div className="flex items-center justify-between gap-4 rounded-md border p-3">
          <div className="space-y-0.5">
            <Label htmlFor="target-adaptive" className="text-sm cursor-pointer">
              Adapt to recent &amp; upcoming training
            </Label>
            <p className="text-xs text-muted-foreground">
              Keep carbs (and a little extra protein) up while you recover from hard days, and load
              carbs ahead of big sessions, your taper and race week.
            </p>
          </div>
          <Switch
            id="target-adaptive"
            checked={adaptive}
            onCheckedChange={setAdaptive}
            data-testid="switch-adaptive"
            aria-label="Adapt to recent and upcoming training"
          />
        </div>
      )}

      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={setTarget.isPending}>
          Cancel
        </Button>
        <Button
          onClick={submit}
          disabled={!valid || setTarget.isPending}
          aria-busy={setTarget.isPending}
          data-testid="button-save-targets"
        >
          {setTarget.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
          {setTarget.isPending ? "Saving…" : "Save targets"}
        </Button>
      </DialogFooter>
    </>
  );
}

/** Editor for the user's macro/calorie targets (FR-5.2). */
export function TargetsDialog({
  open,
  current,
  onClose,
}: {
  readonly open: boolean;
  readonly current: NutritionTarget | null;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent data-testid="dialog-targets">
        {open && <TargetsForm key={current?.id ?? "new"} current={current} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}
