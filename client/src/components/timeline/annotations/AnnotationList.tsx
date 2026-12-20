import type { TimelineAnnotation, TimelineAnnotationType } from "@shared/schema";
import { differenceInDays, format, parseISO } from "date-fns";
import { Pencil, Trash2 } from "lucide-react";
import { useState } from "react";

import {
  annotationTypeLabel,
  TYPE_COLORS,
  TYPE_LABELS,
} from "@/components/timeline/annotation-style";
import { AnnotationTypeIcon } from "@/components/timeline/AnnotationTypeIcon";
import { ConfirmDialog } from "@/components/timeline/ConfirmDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataList } from "@/components/ui/data-list";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

function formatDateRange(startDate: string, endDate: string): string {
  const start = parseISO(startDate);
  const end = parseISO(endDate);
  const days = differenceInDays(end, start) + 1;
  const dayLabel = days === 1 ? "1 day" : `${days} days`;
  const startStr = format(start, "MMM d, yyyy");
  if (startDate === endDate) return `${startStr} · ${dayLabel}`;
  const endStr = format(end, "MMM d, yyyy");
  return `${startStr} – ${endStr} · ${dayLabel}`;
}

interface AnnotationListProps {
  readonly annotations: TimelineAnnotation[] | undefined;
  readonly isLoading: boolean;
  readonly isDeleting: boolean;
  readonly onDelete: (id: string) => void;
  readonly onEdit?: (annotation: TimelineAnnotation) => void;
}

export function AnnotationList({
  annotations,
  isLoading,
  isDeleting,
  onDelete,
  onEdit,
}: AnnotationListProps) {
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const pendingAnnotation = pendingDeleteId
    ? annotations?.find((a) => a.id === pendingDeleteId)
    : null;
  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-6" data-testid="annotations-loading">
        <LoadingSpinner label="Loading annotations" iconClassName="h-4 w-4" />
      </div>
    );
  }
  if (!annotations || annotations.length === 0) {
    return (
      <p className="text-sm text-muted-foreground text-center py-6" data-testid="annotations-empty">
        No annotations yet.
      </p>
    );
  }
  return (
    <TooltipProvider>
      <DataList className="space-y-2" data-testid="annotations-list">
        {annotations.map((annotation) => {
          const annotationType = annotation.type as TimelineAnnotationType;
          return (
            <li
              key={annotation.id}
              className="flex items-start gap-3 rounded border p-3"
              data-testid={`annotation-item-${annotation.id}`}
            >
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant="outline" className={`text-[10px] ${TYPE_COLORS[annotationType]}`}>
                    <AnnotationTypeIcon type={annotationType} className="h-3 w-3 mr-1" />
                    {TYPE_LABELS[annotationType]}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {formatDateRange(annotation.startDate, annotation.endDate)}
                  </span>
                </div>
                {annotation.note ? (
                  <p className="mt-1 text-sm text-foreground">{annotation.note}</p>
                ) : null}
              </div>
              {onEdit && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        onEdit(annotation);
                      }}
                      data-testid={`button-edit-annotation-${annotation.id}`}
                      aria-label={`Edit ${annotationTypeLabel(annotationType)} annotation`}
                    >
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>Edit annotation</TooltipContent>
                </Tooltip>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
                    onClick={(e) => {
                      if (isDeleting) e.preventDefault();
                      else setPendingDeleteId(annotation.id);
                    }}
                    aria-disabled={isDeleting}
                    data-testid={`button-delete-annotation-${annotation.id}`}
                    aria-label={`Delete ${TYPE_LABELS[annotationType]} annotation`}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Delete annotation</TooltipContent>
              </Tooltip>
            </li>
          );
        })}
      </DataList>
      <ConfirmDialog
        open={pendingDeleteId !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteId(null);
        }}
        title="Delete annotation?"
        description={
          pendingAnnotation
            ? `The ${TYPE_LABELS[pendingAnnotation.type as TimelineAnnotationType]} annotation will be permanently removed.`
            : "This annotation will be permanently removed."
        }
        confirmText="Delete"
        isDestructive
        isPending={isDeleting}
        onConfirm={() => {
          if (!pendingDeleteId) return;
          onDelete(pendingDeleteId);
          setPendingDeleteId(null);
        }}
        confirmTestId="confirm-delete-annotation"
      />
    </TooltipProvider>
  );
}
