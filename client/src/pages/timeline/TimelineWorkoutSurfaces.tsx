import type { TimelineEntry } from "@shared/schema";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

// ⚡ Bolt: import the dialogs from their own modules, not the
// `@/components/timeline` barrel. The eager Timeline page imports that barrel
// too, so going through it bundled these lazy-only dialogs (~44 kB source)
// into the eager Timeline chunk instead of this lazy one.
import { AnnotationsDialog } from "@/components/timeline/AnnotationsDialog";
import { CombineWorkoutsDialog } from "@/components/timeline/combine-workouts-dialog/CombineWorkoutsDialog";
import ImportPreviewDialog from "@/components/timeline/ImportPreviewDialog";
import { MissedRecoveryDialog } from "@/components/timeline/missed-recovery";
import SchedulePlanDialog from "@/components/timeline/SchedulePlanDialog";
import SkipConfirmDialog from "@/components/timeline/SkipConfirmDialog";
import { AdhocLogSheet } from "@/components/workout-detail/AdhocLogSheet";
import { LogSheet } from "@/components/workout-detail/LogSheet";
import { PreviewSheet } from "@/components/workout-detail/PreviewSheet";
import { ReviewSurface } from "@/components/workout-detail/ReviewSurface";
import { SkippedSheet } from "@/components/workout-detail/SkippedSheet";
import type { useToast } from "@/hooks/use-toast";
import { useTimelineState } from "@/hooks/useTimelineState";

import type { useEmbeddedCoachRouting } from "./useEmbeddedCoachRouting";
import type { useMissedRecoveryFlow } from "./useMissedRecoveryFlow";
import type { useTimelineDialogState } from "./useTimelineDialogState";
import type { useTimelineSurfaceSelection } from "./useTimelineSurfaceSelection";
import { useTimelineTitleMutation } from "./useTimelineTitleMutation";

type TimelineState = ReturnType<typeof useTimelineState>;
type SurfaceSelectionState = ReturnType<typeof useTimelineSurfaceSelection>;
type CoachRoutingState = ReturnType<typeof useEmbeddedCoachRouting>;
type DialogState = ReturnType<typeof useTimelineDialogState>;
type ToastFn = ReturnType<typeof useToast>["toast"];

// Props are grouped by producer hook slice — Timeline passes each hook's
// return object straight through (Pick keeps the contract explicit about
// which members this component actually consumes).
interface TimelineWorkoutSurfacesProps {
  readonly isMobile: boolean;
  readonly toast: ToastFn;
  readonly adhocOpen: boolean;
  readonly onAdhocOpenChange: (open: boolean) => void;
  /** Entry selection for the five workout sheets (useTimelineSurfaceSelection). */
  readonly surfaces: Pick<
    SurfaceSelectionState,
    | "previewEntry"
    | "setPreviewEntry"
    | "futureEditEntry"
    | "setFutureEditEntry"
    | "logEntry"
    | "setLogEntry"
    | "reviewEntry"
    | "setReviewEntry"
    | "skippedEntry"
    | "setSkippedEntry"
  >;
  /** Embedded-coach routing shared across all sheets (useEmbeddedCoachRouting). */
  readonly coach: Pick<
    CoachRoutingState,
    | "embeddedCoachEntryId"
    | "embeddedCoachSeedNonce"
    | "embeddedCoachSeedText"
    | "mobileCoachPanelOpen"
    | "openEmbeddedCoach"
    | "closeEmbeddedCoach"
    | "closeWorkoutSurfaces"
    | "showMobileCoachPanel"
    | "showWorkoutDetails"
  >;
  /** Workout actions + skip confirm (useTimelineState().workoutActions). */
  readonly actions: Pick<
    TimelineState["workoutActions"],
    | "skipConfirmEntry"
    | "setSkipConfirmEntry"
    | "handleMarkComplete"
    | "handleChangeStatus"
    | "handleDelete"
    | "confirmSkip"
    | "logWorkoutMutation"
  >;
  /** Plan scheduling + CSV import preview (useTimelineState().planImport). */
  readonly planImport: Pick<
    TimelineState["planImport"],
    | "schedulingPlanId"
    | "setSchedulingPlanId"
    | "startDate"
    | "setStartDate"
    | "schedulePlanMutation"
    | "csvPreview"
    | "setCsvPreview"
    | "confirmImport"
    | "importMutation"
  >;
  /** Combine-workouts dialog (useTimelineState().combine). */
  readonly combine: Pick<
    TimelineState["combine"],
    | "showCombineDialog"
    | "setShowCombineDialog"
    | "combiningEntry"
    | "setCombiningEntry"
    | "combineSecondEntry"
    | "setCombineSecondEntry"
    | "handleCombine"
    | "handleConfirmCombine"
    | "combineWorkoutsMutation"
  >;
  /** Annotations dialog (useTimelineDialogState). */
  readonly annotations: Pick<
    DialogState,
    | "annotationsDialogOpen"
    | "setAnnotationsDialogOpen"
    | "annotationInitialDate"
    | "setAnnotationInitialDate"
    | "editingAnnotation"
    | "setEditingAnnotation"
  >;
  /** Reschedule, so the skip dialog can offer moving a session instead of skipping it. */
  readonly onMoveEntry?: (entry: TimelineEntry, newDate: string) => void;
  readonly isMovingEntry?: boolean;
  /** Missed-session recovery: the open sheet, and the way into it from the log sheet. */
  readonly missedRecovery?: ReturnType<typeof useMissedRecoveryFlow>;
}

function isMobileCoachPanelActive(
  isMobile: boolean,
  entry: TimelineEntry | null,
  embeddedCoachEntryId: string | null,
  mobileCoachPanelOpen: boolean,
): boolean {
  return Boolean(isMobile && mobileCoachPanelOpen && embeddedCoachEntryId === entry?.id);
}

export function TimelineWorkoutSurfaces({
  isMobile,
  toast,
  adhocOpen,
  onAdhocOpenChange,
  surfaces,
  coach,
  actions,
  planImport,
  combine,
  annotations,
  onMoveEntry,
  isMovingEntry,
  missedRecovery,
}: Readonly<TimelineWorkoutSurfacesProps>) {
  const {
    previewEntry,
    setPreviewEntry,
    futureEditEntry,
    setFutureEditEntry,
    logEntry,
    setLogEntry,
    reviewEntry,
    setReviewEntry,
    skippedEntry,
    setSkippedEntry,
  } = surfaces;
  const {
    embeddedCoachEntryId,
    embeddedCoachSeedNonce,
    embeddedCoachSeedText,
    mobileCoachPanelOpen,
    openEmbeddedCoach,
    closeEmbeddedCoach,
    closeWorkoutSurfaces,
    showMobileCoachPanel: onShowCoachPanel,
    showWorkoutDetails: onShowWorkoutDetails,
  } = coach;
  // Closing the coach chat and closing the embedded coach are the same
  // action today (Timeline passed closeEmbeddedCoach for both).
  const onCloseCoachChat = closeEmbeddedCoach;
  const {
    skipConfirmEntry,
    setSkipConfirmEntry,
    handleMarkComplete,
    handleChangeStatus,
    handleDelete,
    confirmSkip,
    logWorkoutMutation,
  } = actions;
  const {
    schedulingPlanId,
    setSchedulingPlanId,
    startDate,
    setStartDate,
    schedulePlanMutation,
    csvPreview,
    setCsvPreview,
    confirmImport,
    importMutation,
  } = planImport;
  const {
    showCombineDialog,
    setShowCombineDialog,
    combiningEntry,
    setCombiningEntry,
    combineSecondEntry,
    setCombineSecondEntry,
    handleCombine,
    handleConfirmCombine,
    combineWorkoutsMutation,
  } = combine;
  const {
    annotationsDialogOpen,
    setAnnotationsDialogOpen,
    annotationInitialDate,
    setAnnotationInitialDate,
    editingAnnotation,
    setEditingAnnotation,
  } = annotations;
  const [completionSuccessEntryId, setCompletionSuccessEntryId] = useState<string | null>(null);
  const logEntryRef = useRef(logEntry);
  // Sync synchronously during commit so a mutation promise resolving between
  // the dismiss render and a passive effect still sees the cleared entry.
  useLayoutEffect(() => {
    logEntryRef.current = logEntry;
  }, [logEntry]);
  const titleMutation = useTimelineTitleMutation({
    setPreviewEntry,
    setFutureEditEntry,
    setLogEntry,
    setReviewEntry,
    setSkippedEntry,
  });
  const handleRenameTitle = (entry: TimelineEntry, title: string) => {
    titleMutation.mutate({ entry, title });
  };

  useEffect(() => {
    if (completionSuccessEntryId && reviewEntry?.id !== completionSuccessEntryId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clears stale success callout when review surface transitions to a different entry
      setCompletionSuccessEntryId(null);
    }
  }, [completionSuccessEntryId, reviewEntry?.id]);

  return (
    <>
      <AdhocLogSheet open={adhocOpen} onClose={() => onAdhocOpenChange(false)} />

      <SchedulePlanDialog
        open={!!schedulingPlanId}
        onOpenChange={(open) => !open && setSchedulingPlanId(null)}
        startDate={startDate}
        onStartDateChange={setStartDate}
        onSchedule={() =>
          schedulingPlanId &&
          schedulePlanMutation.mutate({ planId: schedulingPlanId, startDate })
        }
        isPending={schedulePlanMutation.isPending}
      />

      <LogSheet
        entry={logEntry}
        onClose={closeWorkoutSurfaces}
        isLogging={logWorkoutMutation.isPending}
        onLogAsPlanned={(entry, rpeOverride, noteOverride) => {
          return new Promise<void>((resolve, reject) => {
            handleMarkComplete({
              ...entry,
              rpe: rpeOverride ?? null,
              notes: noteOverride,
            }, {
              onSuccess: (completedEntry) => {
                const userDismissedLogSheet = logEntryRef.current?.id !== entry.id;
                closeEmbeddedCoach();
                setLogEntry(null);
                if (!userDismissedLogSheet) {
                  setReviewEntry(completedEntry);
                  setCompletionSuccessEntryId(completedEntry.id);
                }
                resolve();
              },
              // Queued offline: no log to review yet, so the sheet just closes
              // (CL55, CODEBASE_ANALYSIS_2026-10-03).
              onQueued: () => {
                closeEmbeddedCoach();
                setLogEntry(null);
                resolve();
              },
              onError: reject,
            });
          });
        }}
        onSkip={(entry) => {
          closeEmbeddedCoach();
          setLogEntry(null);
          setSkipConfirmEntry(entry);
        }}
        onRecover={
          missedRecovery
            ? (entry, action) => {
                closeEmbeddedCoach();
                setLogEntry(null);
                missedRecovery.recover(entry, action);
              }
            : undefined
        }
        onAskCoach={openEmbeddedCoach}
        coachChatOpen={embeddedCoachEntryId === logEntry?.id}
        coachChatNonce={embeddedCoachSeedNonce}
        coachSeedText={embeddedCoachSeedText}
        mobileCoachPanelOpen={isMobileCoachPanelActive(isMobile, logEntry, embeddedCoachEntryId, mobileCoachPanelOpen)}
        onCloseCoachChat={onCloseCoachChat}
        onShowCoachPanel={onShowCoachPanel}
        onShowWorkoutDetails={onShowWorkoutDetails}
        onRenameTitle={handleRenameTitle}
        isRenamingTitle={titleMutation.isRenamingEntry(logEntry)}
      />

      <LogSheet
        mode="edit"
        entry={futureEditEntry}
        onClose={closeWorkoutSurfaces}
        onSkip={(entry) => {
          closeEmbeddedCoach();
          setFutureEditEntry(null);
          setSkipConfirmEntry(entry);
        }}
        onAskCoach={openEmbeddedCoach}
        coachChatOpen={embeddedCoachEntryId === futureEditEntry?.id}
        coachChatNonce={embeddedCoachSeedNonce}
        coachSeedText={embeddedCoachSeedText}
        mobileCoachPanelOpen={isMobileCoachPanelActive(isMobile, futureEditEntry, embeddedCoachEntryId, mobileCoachPanelOpen)}
        onCloseCoachChat={onCloseCoachChat}
        onShowCoachPanel={onShowCoachPanel}
        onShowWorkoutDetails={onShowWorkoutDetails}
        onRenameTitle={handleRenameTitle}
        isRenamingTitle={titleMutation.isRenamingEntry(futureEditEntry)}
      />

      <SkippedSheet
        key={skippedEntry?.id ?? "skipped-sheet"}
        entry={skippedEntry}
        onClose={closeWorkoutSurfaces}
        onAskCoach={openEmbeddedCoach}
        coachChatOpen={embeddedCoachEntryId === skippedEntry?.id}
        coachChatNonce={embeddedCoachSeedNonce}
        coachSeedText={embeddedCoachSeedText}
        mobileCoachPanelOpen={isMobileCoachPanelActive(isMobile, skippedEntry, embeddedCoachEntryId, mobileCoachPanelOpen)}
        onCloseCoachChat={onCloseCoachChat}
        onShowCoachPanel={onShowCoachPanel}
        onShowWorkoutDetails={onShowWorkoutDetails}
        onRenameTitle={handleRenameTitle}
        isRenamingTitle={titleMutation.isRenamingEntry(skippedEntry)}
        onUndoSkip={(entry) => {
          closeEmbeddedCoach();
          setSkippedEntry(null);
          handleChangeStatus(entry, "planned");
        }}
        onDelete={(entry) => {
          closeEmbeddedCoach();
          setSkippedEntry(null);
          handleDelete(entry);
        }}
      />

      <ReviewSurface
        key={reviewEntry?.id ?? "review-surface"}
        entry={reviewEntry}
        onClose={() => {
          setCompletionSuccessEntryId(null);
          closeWorkoutSurfaces();
        }}
        onAskCoach={openEmbeddedCoach}
        coachChatOpen={embeddedCoachEntryId === reviewEntry?.id}
        coachChatNonce={embeddedCoachSeedNonce}
        coachSeedText={embeddedCoachSeedText}
        mobileCoachPanelOpen={isMobileCoachPanelActive(isMobile, reviewEntry, embeddedCoachEntryId, mobileCoachPanelOpen)}
        onCloseCoachChat={onCloseCoachChat}
        onShowCoachPanel={onShowCoachPanel}
        onShowWorkoutDetails={onShowWorkoutDetails}
        onRenameTitle={handleRenameTitle}
        isRenamingTitle={titleMutation.isRenamingEntry(reviewEntry)}
        showCompletionSuccess={reviewEntry?.id === completionSuccessEntryId}
        onMarkPlanned={(entry) => {
          closeEmbeddedCoach();
          setReviewEntry(null);
          setCompletionSuccessEntryId(null);
          handleChangeStatus(entry, "planned");
        }}
        onDelete={(entry) => {
          closeEmbeddedCoach();
          setReviewEntry(null);
          setCompletionSuccessEntryId(null);
          handleDelete(entry);
        }}
        // The only way into combine mode: the sheet closes so the athlete can
        // tap the second workout on the timeline. A3 (CODEBASE_ANALYSIS_2026-10-03)
        onCombine={(entry) => {
          closeEmbeddedCoach();
          setReviewEntry(null);
          setCompletionSuccessEntryId(null);
          handleCombine(entry);
        }}
      />

      <PreviewSheet
        entry={previewEntry}
        onClose={closeWorkoutSurfaces}
        onAskCoach={openEmbeddedCoach}
        coachChatOpen={embeddedCoachEntryId === previewEntry?.id}
        coachChatNonce={embeddedCoachSeedNonce}
        coachSeedText={embeddedCoachSeedText}
        mobileCoachPanelOpen={isMobileCoachPanelActive(isMobile, previewEntry, embeddedCoachEntryId, mobileCoachPanelOpen)}
        onCloseCoachChat={onCloseCoachChat}
        onShowCoachPanel={onShowCoachPanel}
        onShowWorkoutDetails={onShowWorkoutDetails}
        onRenameTitle={handleRenameTitle}
        isRenamingTitle={titleMutation.isRenamingEntry(previewEntry)}
        onMove={() => {
          closeEmbeddedCoach();
          setPreviewEntry(null);
          toast({
            title: "Use the move icon on the card",
            description: "Drag, or use the calendar menu in the card's top corner.",
          });
        }}
        onSkip={(entry) => {
          closeEmbeddedCoach();
          setPreviewEntry(null);
          setSkipConfirmEntry(entry);
        }}
        onEditWorkout={(entry) => {
          closeEmbeddedCoach();
          setPreviewEntry(null);
          setFutureEditEntry(entry);
        }}
      />

      {missedRecovery ? (
        <MissedRecoveryDialog request={missedRecovery.request} onClose={missedRecovery.close} />
      ) : null}

      <SkipConfirmDialog
        entry={skipConfirmEntry}
        onOpenChange={() => setSkipConfirmEntry(null)}
        onConfirm={confirmSkip}
        onMove={onMoveEntry}
        isMoving={isMovingEntry}
      />

      <ImportPreviewDialog
        preview={csvPreview}
        onOpenChange={() => setCsvPreview(null)}
        onConfirm={confirmImport}
        isPending={importMutation.isPending}
      />

      <CombineWorkoutsDialog
        // A new pair starts from its own answers, not the last pair's.
        key={`${combiningEntry?.id}+${combineSecondEntry?.id}`}
        open={showCombineDialog}
        onOpenChange={(open) => {
          setShowCombineDialog(open);
          if (!open) {
            setCombiningEntry(null);
            setCombineSecondEntry(null);
          }
        }}
        entry1={combiningEntry}
        entry2={combineSecondEntry}
        onConfirm={handleConfirmCombine}
        isPending={combineWorkoutsMutation.isPending}
      />

      <AnnotationsDialog
        open={annotationsDialogOpen}
        onOpenChange={(open) => {
          setAnnotationsDialogOpen(open);
          if (!open) {
            setAnnotationInitialDate(undefined);
            setEditingAnnotation(null);
          }
        }}
        initialDate={annotationInitialDate}
        editingAnnotation={editingAnnotation}
      />
    </>
  );
}
