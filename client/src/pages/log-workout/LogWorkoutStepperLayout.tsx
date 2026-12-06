import { Check, Loader2 } from "lucide-react";
import { Suspense, useEffect, useLayoutEffect, useReducer, useRef } from "react";

import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { WorkoutHeader } from "@/components/workout/WorkoutHeader";
import type { useToast } from "@/hooks/use-toast";
import type { WorkoutStep } from "@/hooks/useLogWorkoutDraft";
import type { ParseFromImagePayload, ParseWorkoutStructureResponse } from "@/lib/api";
import { ignoreResult } from "@/lib/ignoreResult";
import { lazyWithReload } from "@/lib/lazyWithReload";
import { cn } from "@/lib/utils";

import type {
  ComposerAutoParseProps,
  ComposerExerciseProps,
  ComposerTextProps,
  ComposerVoiceProps,
} from "./sharedComposerProps";
import { CaptureStep } from "./steps/CaptureStep";
import type { ReflectFields } from "./steps/ReflectStep";

// Steps 2 and 3 are code-split: only Capture is on screen when the page opens,
// yet the static imports put the structure editor (StructureBlocksEditor,
// WorkoutStructureEditor, useStructureDrafts), the plan-day picker and Radix
// Select in the route's first download. Splitting them cut the /log route's
// static closure from 344.7 kB / 108.0 kB gzip to 273.3 kB / 87.8 kB gzip.
// The chunks are warmed as soon as the page mounts (see the effect below), so
// "Continue" normally finds them loaded and the Suspense fallback is only seen
// on a slow connection or when a restored draft opens straight on step 2 or 3.
const loadConfirmStep = () =>
  import("./steps/ConfirmStep").then((m) => ({ default: m.ConfirmStep }));
const loadReflectStep = () =>
  import("./steps/ReflectStep").then((m) => ({ default: m.ReflectStep }));
const ConfirmStep = lazyWithReload(loadConfirmStep);
const ReflectStep = lazyWithReload(loadReflectStep);

function StepFallback() {
  return (
    <output
      className="flex justify-center py-12 text-muted-foreground"
      aria-label="Loading step"
      data-testid="stepper-step-loading"
    >
      <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
    </output>
  );
}

interface LogWorkoutStepperLayoutProps
  extends
    ComposerTextProps,
    ComposerExerciseProps,
    ComposerAutoParseProps,
    ComposerVoiceProps,
    ReflectFields {
  readonly parseNow: (text: string) => void;
  readonly step: WorkoutStep;
  readonly setStep: (step: WorkoutStep) => void;
  readonly title: string;
  readonly setTitle: (value: string) => void;
  readonly date: string;
  readonly setDate: (value: string) => void;
  readonly handleCancel: () => void;
  readonly handleDuplicateLast: () => void;
  readonly isDuplicating: boolean;
  readonly defaultPanelOpen?: boolean;
  readonly toast: ReturnType<typeof useToast>["toast"];
  readonly onParseImage: (
    payload: ParseFromImagePayload,
    opts?: { onSuccess?: (parsed: ParseWorkoutStructureResponse) => void },
  ) => void;
  readonly isParsingImage: boolean;
  /** Ends dictation; `onStopped` runs once its last words are in freeText. */
  readonly stopListening: (onStopped?: () => void) => void;
}

const STEP_LABELS: Record<WorkoutStep, string> = {
  1: "Capture",
  2: "Confirm",
  3: "Reflect",
};

export function LogWorkoutStepperLayout(props: LogWorkoutStepperLayoutProps) {
  const {
    step,
    setStep,
    title,
    setTitle,
    date,
    setDate,
    freeText,
    setFreeText,
    exerciseBlocks,
    exerciseData,
    addExercise,
    updateBlock,
    removeBlock,
    reorderBlocks,
    weightUnit,
    distanceUnit,
    autoParsing,
    autoParseError,
    parseDiagnostics,
    parseNow,
    cancelAutoParse,
    structureBlocks,
    setStructureBlocks,
    isListening,
    isSupported,
    interimTranscript,
    toggleListening,
    stopListening,
    handleCancel,
    handleDuplicateLast,
    isDuplicating,
    defaultPanelOpen,
    toast,
    onParseImage,
    isParsingImage,
  } = props;
  // Parse-checkpoint state lives here (above CaptureStep) so it survives
  // CaptureStep unmounting on step transitions. Returning to Capture after
  // an in-flight parse fails would otherwise reseed the ref to the edited
  // text and skip the next re-parse, persisting stale blocks (Codex P1).
  // Fetch the later steps while the athlete is still describing the session,
  // so stepping forward does not wait on the network. A failed warm-up is
  // ignored here: the lazy component retries the import when it renders, and
  // lazyWithReload handles a chunk a deploy removed.
  useEffect(() => {
    loadConfirmStep().catch(ignoreResult);
    loadReflectStep().catch(ignoreResult);
  }, []);

  const lastParsedTextRef = useRef("");
  const pendingParseTextRef = useRef<string | null>(null);
  useEffect(() => {
    if (!autoParsing && !autoParseError && pendingParseTextRef.current !== null) {
      lastParsedTextRef.current = pendingParseTextRef.current;
      pendingParseTextRef.current = null;
    }
  }, [autoParsing, autoParseError]);

  const advanceWithText = (text: string) => {
    const hasText = text.trim().length > 0;
    const hasBlocks = exerciseBlocks.length > 0;
    const needsParse = hasText && (text !== lastParsedTextRef.current || !hasBlocks);
    if (needsParse) {
      pendingParseTextRef.current = text;
      parseNow(text);
    }
    setStep(2);
  };

  // "Continue to exercises" ends any dictation and waits for its last words
  // before it parses and changes step. The mic controls unmount with Capture,
  // so a live session went on appending everything said afterwards to a
  // description nobody could see, and the phrase being spoken was left out
  // of the parse. stopListening calls back once the recogniser's final result
  // is in freeText (at once when nothing is dictating, or when a stop the mic
  // button started has finished); the re-render that callback asks for
  // carries that text to the effect below (CL30, CODEBASE_ANALYSIS_2026-10-03).
  const continueRef = useRef<"idle" | "waiting" | "ready">("idle");
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    if (continueRef.current !== "ready") return;
    continueRef.current = "idle";
    advanceWithText(freeText);
  });

  const advanceFromCapture = () => {
    if (continueRef.current !== "idle") return;
    continueRef.current = "waiting";
    stopListening(() => {
      continueRef.current = "ready";
      rerender();
    });
  };

  // Shared props passed to both CaptureStep (which forwards them to
  // WorkoutComposer) and ConfirmStep (which forwards them to DraftExerciseTable).
  const exerciseTableProps = {
    exerciseBlocks,
    exerciseData,
    addExercise,
    updateBlock,
    removeBlock,
    reorderBlocks,
    weightUnit,
    distanceUnit,
    autoParsing,
    parseDiagnostics,
    cancelAutoParse,
    structureBlocks,
    setStructureBlocks,
  };

  return (
    <PageContainer size="form" className="pb-28 md:pb-8 min-h-screen">
      <WorkoutHeader
        onDuplicateLast={step === 1 ? handleDuplicateLast : undefined}
        isDuplicating={isDuplicating}
      />

      <StepIndicator current={step} onJump={setStep} />
      <span
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="stepper-step-announcement"
      >
        Step {step} of 3: {STEP_LABELS[step]}
      </span>

      <div className="mt-6">
        {step === 1 && (
          <CaptureStep
            title={title}
            setTitle={setTitle}
            date={date}
            setDate={setDate}
            freeText={freeText}
            setFreeText={setFreeText}
            {...exerciseTableProps}
            autoParseError={autoParseError}
            isListening={isListening}
            isSupported={isSupported}
            interimTranscript={interimTranscript}
            toggleListening={toggleListening}
            stopListening={stopListening}
            toast={toast}
            defaultPanelOpen={defaultPanelOpen}
            onParseImage={onParseImage}
            isParsingImage={isParsingImage}
            onCancel={handleCancel}
            onContinue={advanceFromCapture}
          />
        )}

        <Suspense fallback={<StepFallback />}>
          {step === 2 && (
            <ConfirmStep
              freeText={freeText}
              {...exerciseTableProps}
              onBack={() => setStep(1)}
              onContinue={() => setStep(3)}
            />
          )}

          {step === 3 && (
            // The reflect fields ride through untouched, so they are spread from
            // props wholesale instead of being relayed name by name.
            <ReflectStep {...props} onBack={() => setStep(2)} />
          )}
        </Suspense>
      </div>
    </PageContainer>
  );
}

interface StepIndicatorProps {
  readonly current: WorkoutStep;
  readonly onJump: (step: WorkoutStep) => void;
}

function stepAriaLabel(s: WorkoutStep, isDone: boolean, isActive: boolean): string {
  const label = STEP_LABELS[s];
  if (isDone) return `Step ${s}: ${label}, completed`;
  if (isActive) return `Step ${s}: ${label}, current`;
  return `Step ${s}: ${label}`;
}

function StepIndicator({ current, onJump }: StepIndicatorProps) {
  const steps: WorkoutStep[] = [1, 2, 3];
  return (
    <ol
      className="flex items-center gap-2"
      aria-label="Workout logging progress"
      data-testid="stepper-indicator"
    >
      {steps.map((s, idx) => {
        const isActive = s === current;
        const isDone = s < current;
        // Allow jumping back, but not forward — forward must go through the
        // step's Continue button so any per-step side-effects (parsing,
        // validation) actually run.
        const canJump = s < current;
        return (
          <li key={s} className="flex items-center gap-2 flex-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={canJump ? () => onJump(s) : undefined}
              disabled={!canJump && !isActive}
              aria-current={isActive ? "step" : undefined}
              aria-label={stepAriaLabel(s, isDone, isActive)}
              className={cn(
                "flex w-full items-center gap-2 justify-start px-2 py-1.5 h-auto rounded-md",
                isActive && "bg-primary/10 text-primary",
                isDone && "text-muted-foreground",
              )}
              data-testid={`stepper-step-${s}`}
            >
              <span
                className={cn(
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                  isActive && "bg-primary text-primary-foreground",
                  isDone && "bg-muted text-muted-foreground",
                  !isActive && !isDone && "border border-border text-muted-foreground",
                )}
                aria-hidden="true"
              >
                {isDone ? <Check className="h-3.5 w-3.5" /> : s}
              </span>
              <span className="text-sm font-medium" aria-hidden="true">
                {STEP_LABELS[s]}
              </span>
            </Button>
            {idx < steps.length - 1 && (
              <span
                className={cn("h-px flex-1 bg-border", isDone && "bg-primary/40")}
                aria-hidden
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}
