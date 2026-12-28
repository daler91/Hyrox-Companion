import { useCallback, useState } from "react";
import { useLocation } from "wouter";

import { ConfirmDialog } from "@/components/timeline/ConfirmDialog";
import { Badge } from "@/components/ui/badge";
import { PageContainer } from "@/components/ui/PageContainer";
import { useToast } from "@/hooks/use-toast";
import {
  clearLogWorkoutDraft,
  FIRST_STEP,
  type WorkoutStep,
} from "@/hooks/useLogWorkoutDraft";
import { useUnitPreferences } from "@/hooks/useUnitPreferences";
import { useWorkoutEditor } from "@/hooks/useWorkoutEditor";
import { useWorkoutForm } from "@/hooks/useWorkoutForm";
import { getTodayString } from "@/lib/dateUtils";
import { featureFlags } from "@/lib/featureFlags";

import { LogWorkoutStepperLayout } from "./LogWorkoutStepperLayout";
import { RestoredDraftNotice } from "./RestoredDraftNotice";
import { useDuplicateLastWorkout } from "./useDuplicateLastWorkout";
import {
  useInitialLogWorkoutDraft,
  useLogWorkoutDraftPersistence,
} from "./useLogWorkoutDraftPersistence";

interface LogWorkoutFormProps {
  userKey: string;
}

interface LogWorkoutFormBodyProps extends LogWorkoutFormProps {
  readonly onDiscardDraft: () => void;
}

export function LogWorkoutForm({ userKey }: Readonly<LogWorkoutFormProps>) {
  // Discarding a restored draft clears it and remounts the form, which then
  // finds no draft and starts blank. CL44 (CODEBASE_ANALYSIS_2026-10-03)
  const [formGeneration, setFormGeneration] = useState(0);
  const discardDraft = useCallback(() => {
    clearLogWorkoutDraft(userKey);
    setFormGeneration((generation) => generation + 1);
  }, [userKey]);
  return <LogWorkoutFormBody key={formGeneration} userKey={userKey} onDiscardDraft={discardDraft} />;
}

function LogWorkoutFormBody({ userKey, onDiscardDraft }: Readonly<LogWorkoutFormBodyProps>) {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const handleCancel = useCallback(() => setLocation("/"), [setLocation]);
  const { weightUnit, distanceUnit, weightLabel, distanceLabel } = useUnitPreferences();
  const initialDraft = useInitialLogWorkoutDraft(userKey);

  const {
    exerciseBlocks,
    exerciseData,
    useTextMode,
    addExercise,
    removeBlock,
    updateBlock,
    reorderBlocks,
    resetEditor,
    autoParsing,
    autoParseError,
    parseDiagnostics,
    parseNow,
    cancelAutoParse,
    parseImageMutation,
    structureBlocks,
    setStructureBlocks,
  } = useWorkoutEditor({
    initialExerciseBlocks: initialDraft?.exerciseBlocks,
    initialExerciseData: initialDraft?.exerciseData,
    initialUseTextMode: initialDraft?.useTextMode,
    initialBlockCounter: initialDraft?.blockCounter,
    initialStructureBlocks: initialDraft?.structureBlocks,
  });

  const {
    title,
    setTitle,
    date,
    setDate,
    freeText,
    setFreeText,
    notes,
    setNotes,
    rpe,
    setRpe,
    durationMinutes,
    setDurationMinutes,
    distance,
    setDistance,
    avgHeartrate,
    setAvgHeartrate,
    maxHeartrate,
    setMaxHeartrate,
    planId,
    setPlanId,
    planDayId,
    setPlanDayId,
    offPlan,
    setOffPlan,
    timeOfDayMin,
    setTimeOfDayMin,
    voiceInput,
    notesVoiceInput,
    saveMutation,
    handleSave,
  } = useWorkoutForm({
    useTextMode,
    exerciseBlocks,
    exerciseData,
    structureBlocks,
    weightLabel,
    distanceUnit,
    initialValues: initialDraft
      ? {
          title: initialDraft.title,
          date: initialDraft.date,
          freeText: initialDraft.freeText,
          notes: initialDraft.notes,
          rpe: initialDraft.rpe,
          durationMinutes: initialDraft.durationMinutes,
          distance: initialDraft.distance,
          avgHeartrate: initialDraft.avgHeartrate,
          maxHeartrate: initialDraft.maxHeartrate,
          planId: initialDraft.planId,
          planDayId: initialDraft.planDayId,
          offPlan: initialDraft.offPlan,
          timeOfDayMin: initialDraft.timeOfDayMin,
        }
      : undefined,
    onSaveSuccess: () => clearLogWorkoutDraft(userKey),
  });

  const { isListening, isSupported, interimTranscript, stopListening, toggleListening } =
    voiceInput;

  const {
    isListening: isNotesListening,
    isSupported: isNotesSupported,
    interimTranscript: notesInterim,
    toggleListening: toggleNotesListening,
  } = notesVoiceInput;

  const { handleDuplicateLast, isDuplicating } = useDuplicateLastWorkout({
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
    unitPreferences: { weightUnit, distanceUnit },
  });

  const [step, setStep] = useState<WorkoutStep>(initialDraft?.step ?? FIRST_STEP);

  useLogWorkoutDraftPersistence({
    userKey,
    initialDraft,
    title,
    date,
    freeText,
    notes,
    rpe,
    timeOfDayMin,
    durationMinutes,
    distance,
    avgHeartrate,
    maxHeartrate,
    planId,
    planDayId,
    offPlan,
    useTextMode,
    exerciseBlocks,
    exerciseData,
    structureBlocks,
    step,
    toast,
  });

  const hasWorkoutDetails = exerciseBlocks.length > 0 || structureBlocks.length > 0 || freeText.trim().length > 0;
  // Duplicating replaces the exercises, title and notes, and draft persistence
  // then overwrites the saved draft, so ask before throwing entered work away.
  // U30 (CODEBASE_ANALYSIS_2026-10-03)
  const [confirmDuplicateOpen, setConfirmDuplicateOpen] = useState(false);
  const hasEnteredWork =
    hasWorkoutDetails || title.trim().length > 0 || notes.trim().length > 0;
  const requestDuplicateLast = () => {
    if (hasEnteredWork) {
      setConfirmDuplicateOpen(true);
      return;
    }
    handleDuplicateLast();
  };
  const activeEditorMode = featureFlags.emomBuilderEnabled ? "structured-emom" : "legacy-text";
  const handleDiscardDraft = () => {
    onDiscardDraft();
    toast({ title: "Draft discarded" });
  };

  return (
    <>
      {!import.meta.env.PROD && (
        <PageContainer size="form" className="pt-3 pb-0 md:pt-3 md:pb-0">
          <Badge variant="outline" data-testid="badge-editor-mode-diagnostics">
            Editor mode: {activeEditorMode}
          </Badge>
        </PageContainer>
      )}
      {initialDraft && (
        <PageContainer size="form" className="pt-3 pb-0 md:pt-3 md:pb-0">
          <RestoredDraftNotice
            date={date}
            onUseToday={() => setDate(getTodayString())}
            onDiscard={handleDiscardDraft}
          />
        </PageContainer>
      )}
      <LogWorkoutStepperLayout
      step={step}
      setStep={setStep}
      title={title}
      setTitle={setTitle}
      date={date}
      setDate={setDate}
      rpe={rpe}
      setRpe={setRpe}
      timeOfDayMin={timeOfDayMin}
      setTimeOfDayMin={setTimeOfDayMin}
      durationMinutes={durationMinutes}
      setDurationMinutes={setDurationMinutes}
      distance={distance}
      setDistance={setDistance}
      avgHeartrate={avgHeartrate}
      setAvgHeartrate={setAvgHeartrate}
      maxHeartrate={maxHeartrate}
      setMaxHeartrate={setMaxHeartrate}
      distanceLabel={distanceLabel}
      planId={planId}
      setPlanId={setPlanId}
      planDayId={planDayId}
      setPlanDayId={setPlanDayId}
      offPlan={offPlan}
      setOffPlan={setOffPlan}
      notes={notes}
      setNotes={setNotes}
      freeText={freeText}
      setFreeText={setFreeText}
      exerciseBlocks={exerciseBlocks}
      exerciseData={exerciseData}
      addExercise={addExercise}
      updateBlock={updateBlock}
      removeBlock={removeBlock}
      reorderBlocks={reorderBlocks}
      weightUnit={weightUnit}
      distanceUnit={distanceUnit}
      autoParsing={autoParsing}
      autoParseError={autoParseError}
      parseDiagnostics={parseDiagnostics}
      parseNow={parseNow}
      cancelAutoParse={cancelAutoParse}
      structureBlocks={structureBlocks}
      setStructureBlocks={setStructureBlocks}
      isListening={isListening}
      isSupported={isSupported}
      interimTranscript={interimTranscript}
      toggleListening={toggleListening}
      stopListening={stopListening}
      isNotesListening={isNotesListening}
      isNotesSupported={isNotesSupported}
      notesInterim={notesInterim}
      toggleNotesListening={toggleNotesListening}
      handleSave={handleSave}
      isSaving={saveMutation.isPending}
      handleCancel={handleCancel}
      hasWorkoutDetails={hasWorkoutDetails}
      handleDuplicateLast={requestDuplicateLast}
      isDuplicating={isDuplicating}
      defaultPanelOpen={initialDraft?.useTextMode ? true : undefined}
      toast={toast}
      onParseImage={(payload, opts) => parseImageMutation.mutate(payload, opts)}
      isParsingImage={parseImageMutation.isPending}
    />
      <ConfirmDialog
        open={confirmDuplicateOpen}
        onOpenChange={setConfirmDuplicateOpen}
        title="Replace this workout?"
        description="Duplicating your last workout replaces the exercises, title and notes you've entered here. This can't be undone."
        confirmText="Replace"
        onConfirm={handleDuplicateLast}
        isDestructive
        confirmTestId="button-confirm-duplicate-last"
      />
    </>
  );
}
