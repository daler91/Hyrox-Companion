import { useDroppable } from "@dnd-kit/core";
import type {
  FuellingDayPoint,
  PersonalRecord,
  TimelineAnnotation,
  TimelineEntry,
} from "@shared/schema";
import { format, isBefore, isToday, isTomorrow, isYesterday, parseISO } from "date-fns";
import { StickyNote } from "lucide-react";
import React, { forwardRef } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  getBulkDeleteSelectionKey,
  isTimelineEntryBulkDeletable,
} from "@/hooks/workout-actions/bulkDelete";
import { cn } from "@/lib/utils";

import { FuellingDayChip } from "./FuellingDayChip";
import type { RecoverEntryHandler } from "./missed-recovery";
import TimelineWorkoutCard from "./timeline-workout-card";
import { TimelineAnnotationCard } from "./TimelineAnnotationCard";

interface TimelineDateGroupProps {
  date: string;
  entries: TimelineEntry[];
  annotations?: TimelineAnnotation[];
  /** Per-day fuelling progress for the home-screen chip (Phase 2); absent when the nutrition feature is off or out of the fetched range. */
  fuelling?: FuellingDayPoint;
  onMarkComplete: (entry: TimelineEntry) => void;
  onClick: (entry: TimelineEntry) => void;
  onCombineSelect?: (entry: TimelineEntry) => void;
  isCombining?: boolean;
  combiningEntryId?: string | null;
  combiningEntryDate?: string | null;
  personalRecords?: Record<string, PersonalRecord>;
  isAutoCoaching?: boolean;
  onAddAnnotation?: (date: string) => void;
  onEditAnnotation?: (annotation: TimelineAnnotation) => void;
  onDeleteAnnotation?: (id: string) => void;
  isAnnotationDeleting?: boolean;
  onMoveEntry?: (entry: TimelineEntry, newDate: string) => void;
  isMovingEntry?: boolean;
  isBulkSelectMode?: boolean;
  selectedBulkEntryKeys?: ReadonlySet<string>;
  onBulkSelectToggle?: (entry: TimelineEntry) => void;
  /** Missed-session recovery for a missed card (fold / shorten / let go, or undo a let-go). */
  onRecoverEntry?: RecoverEntryHandler;
}

function getDateLabel(dateObj: Date) {
  if (isToday(dateObj)) return "Today";
  if (isTomorrow(dateObj)) return "Tomorrow";
  if (isYesterday(dateObj)) return "Yesterday";
  return format(dateObj, "EEEE, MMM d");
}

function getDotColor(isTodayDate: boolean, isPast: boolean) {
  if (isTodayDate) return "bg-primary";
  if (isPast) return "bg-muted-foreground/30";
  return "bg-muted-foreground/50";
}

function assignForwardedRef<T>(ref: React.ForwardedRef<T>, node: T | null) {
  if (typeof ref === "function") {
    ref(node);
  } else if (ref) {
    ref.current = node;
  }
}

interface TimelineDateHeaderProps {
  readonly date: string;
  readonly dateObj: Date;
  readonly isTodayDate: boolean;
  readonly isPast: boolean;
  readonly fuelling?: FuellingDayPoint;
  readonly weekNumber?: number | null;
  readonly onAddAnnotation?: (date: string) => void;
}

function TimelineDateHeader({
  date,
  dateObj,
  isTodayDate,
  isPast,
  fuelling,
  weekNumber,
  onAddAnnotation,
}: TimelineDateHeaderProps) {
  const label = getDateLabel(dateObj);
  // Hover-revealed on desktop, always-visible below md so touch users see
  // it without needing a hover event. The today row always shows the
  // chip, regardless of breakpoint — that's the primary discoverable
  // entry point for new users who have not yet created any annotations.
  const addNoteClassName = isTodayDate
    ? ""
    : "opacity-100 md:opacity-0 md:group-hover/date:opacity-100 transition-opacity";

  return (
    <div
      className={cn(
        "flex items-center gap-3 mb-3 py-2",
        isTodayDate && "text-primary font-semibold",
      )}
    >
      <div
        className={`h-3 w-3 rounded-full ${getDotColor(isTodayDate, isPast)}`}
        aria-hidden="true"
      />
      <h2 className={cn("whitespace-nowrap", !isTodayDate && "text-muted-foreground")}>
        <time dateTime={date}>{label}</time>
      </h2>
      {/* Wraps internally on narrow screens so the date label keeps one
          line and the fuelling chip / week / note controls stack instead. */}
      <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
        {fuelling ? <FuellingDayChip date={date} fuelling={fuelling} /> : null}
        {weekNumber ? <Badge variant="outline">Week {weekNumber}</Badge> : null}
        {onAddAnnotation ? (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn(
                    "h-8 text-xs text-muted-foreground hover:text-foreground md:h-7",
                    // Past/future rows drop the label on phones so the date, the
                    // fuelling chip and the week badge share one line; today
                    // keeps it, being the entry point new users learn from.
                    isTodayDate ? "px-2" : "w-8 px-0 sm:w-auto sm:px-2",
                    addNoteClassName,
                  )}
                  onClick={() => onAddAnnotation(date)}
                  aria-label={`Log a note for ${label}`}
                  data-testid={`button-add-annotation-${date}`}
                >
                  <StickyNote
                    className={cn("h-3.5 w-3.5", isTodayDate ? "mr-1" : "sm:mr-1")}
                    aria-hidden="true"
                  />
                  <span className={isTodayDate ? undefined : "hidden sm:inline"}>Note</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>Log a note</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : null}
      </div>
    </div>
  );
}

const TimelineDateGroupComponent = forwardRef<HTMLDivElement, TimelineDateGroupProps>(
  (
    {
      date,
      entries,
      annotations,
      fuelling,
      onMarkComplete,
      onClick,
      onCombineSelect,
      isCombining,
      combiningEntryId,
      combiningEntryDate,
      personalRecords,
      isAutoCoaching,
      onAddAnnotation,
      onEditAnnotation,
      onDeleteAnnotation,
      isAnnotationDeleting,
      onMoveEntry,
      isMovingEntry,
      isBulkSelectMode,
      selectedBulkEntryKeys,
      onBulkSelectToggle,
      onRecoverEntry,
    },
    ref,
  ) => {
    const dateObj = parseISO(date);
    const isTodayDate = isToday(dateObj);
    const isPast = isBefore(dateObj, new Date()) && !isTodayDate;
    const hasAnnotations = (annotations?.length ?? 0) > 0;

    // Register as a drop target so a draggable timeline card can be released
    // on the date heading or the space below its entries. `data.date` is
    // read back in the DndContext's onDragEnd handler to fire the move.
    const {
      setNodeRef: setDropNodeRef,
      isOver,
      active,
    } = useDroppable({
      id: `timeline-date:${date}`,
      data: { date },
    });

    // The card itself knows its origin date (entry.data.entry.date) — we
    // only want to highlight drop targets that would actually change the
    // date, not the group the card came from.
    const activeEntryDate = (active?.data?.current as { entry?: { date?: string } } | undefined)
      ?.entry?.date;
    const isDropTarget = isOver && activeEntryDate && activeEntryDate !== date;

    // Defensive: an empty date group with no annotations should not render a
    // visible row — except for today. useTimelineFilters only creates empty
    // groups for annotation start dates and for today (the rest-day marker
    // the initial scroll and the "Jump to today" pill anchor to), so this is
    // a guard against future regressions.
    const isEmptyDay = entries.length === 0 && !hasAnnotations;
    if (isEmptyDay && !isTodayDate) {
      return null;
    }
    const isRestDayToday = isEmptyDay && isTodayDate;
    const annotationHandlers =
      hasAnnotations && onEditAnnotation && onDeleteAnnotation
        ? { onEdit: onEditAnnotation, onDelete: onDeleteAnnotation }
        : null;

    const composedRef = (node: HTMLDivElement | null) => {
      setDropNodeRef(node);
      assignForwardedRef(ref, node);
    };

    return (
      <div
        className={cn(
          "relative pb-4 group/date rounded-md transition-colors",
          isDropTarget && "bg-primary/10 outline outline-2 outline-dashed outline-primary/50",
        )}
        ref={composedRef}
        data-testid={`timeline-date-group-${date}`}
      >
        {isTodayDate && (
          <div className="absolute -left-4 top-0 bottom-0 w-1 bg-primary rounded-full" />
        )}
        <TimelineDateHeader
          date={date}
          dateObj={dateObj}
          isTodayDate={isTodayDate}
          isPast={isPast}
          fuelling={fuelling}
          weekNumber={entries[0]?.weekNumber}
          onAddAnnotation={onAddAnnotation}
        />

        <div className="space-y-2 ml-6">
          {isRestDayToday ? (
            <p className="text-sm text-muted-foreground" data-testid="text-rest-day-today">
              Rest day — nothing scheduled.
            </p>
          ) : null}
          {annotationHandlers
            ? annotations?.map((annotation) => (
                <TimelineAnnotationCard
                  key={annotation.id}
                  annotation={annotation}
                  onEdit={annotationHandlers.onEdit}
                  onDelete={annotationHandlers.onDelete}
                  isDeleting={isAnnotationDeleting}
                />
              ))
            : null}
          {entries.map((entry) => (
            <TimelineWorkoutCard
              key={entry.id}
              entry={entry}
              dayEntries={entries}
              onMarkComplete={onMarkComplete}
              onClick={onClick}
              onCombineSelect={onCombineSelect}
              isCombining={isCombining}
              combiningEntryId={combiningEntryId}
              combiningEntryDate={combiningEntryDate}
              personalRecords={personalRecords}
              isAutoCoaching={isAutoCoaching}
              onMove={onMoveEntry}
              isMoving={isMovingEntry}
              isBulkSelectMode={isBulkSelectMode}
              isBulkSelected={Boolean(
                selectedBulkEntryKeys?.has(getBulkDeleteSelectionKey(entry) ?? ""),
              )}
              canBulkSelect={isTimelineEntryBulkDeletable(entry)}
              onBulkSelectToggle={onBulkSelectToggle}
              onRecover={onRecoverEntry}
            />
          ))}
        </div>
      </div>
    );
  },
);

TimelineDateGroupComponent.displayName = "TimelineDateGroup";

const TimelineDateGroup = React.memo(TimelineDateGroupComponent);
// ⚡ Bolt Performance Optimization:
// Wrap TimelineDateGroup in React.memo so that each date section doesnt re-render
// when other parts of the timeline change (unless its own props change).
export default TimelineDateGroup;
