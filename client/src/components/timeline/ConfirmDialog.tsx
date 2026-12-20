import { Loader2 } from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

interface ConfirmDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string | React.ReactNode;
  readonly confirmText?: string;
  readonly cancelText?: string;
  readonly onConfirm: () => void;
  readonly isPending?: boolean;
  readonly isDestructive?: boolean;
  readonly cancelTestId?: string;
  readonly confirmTestId?: string;
  /**
   * Leave the dialog open when Confirm is pressed. The confirm button is a
   * Radix `AlertDialogAction`, which closes its dialog on click, so without
   * this the dialog is gone before `isPending` can show its spinner. The
   * caller then closes it through `open` once the action settles.
   */
  readonly keepOpenOnConfirm?: boolean;
  /**
   * Extra content between the description and the buttons. Rendered as a
   * sibling of `AlertDialogDescription` rather than inside it, because that
   * component is a `<p>` and interactive controls cannot legally nest there.
   */
  readonly children?: React.ReactNode;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText = "Confirm",
  cancelText = "Cancel",
  onConfirm,
  isPending,
  isDestructive,
  cancelTestId,
  confirmTestId,
  keepOpenOnConfirm,
  children,
}: Readonly<ConfirmDialogProps>) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent aria-busy={isPending || undefined}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter>
          <AlertDialogCancel data-testid={cancelTestId}>{cancelText}</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              // Radix skips its own close when the click's default is prevented.
              if (keepOpenOnConfirm) event.preventDefault();
              onConfirm();
            }}
            className={
              isDestructive
                ? "bg-destructive text-destructive-foreground hover:bg-destructive/90"
                : ""
            }
            data-testid={confirmTestId}
            disabled={isPending}
          >
            {isPending ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
                {confirmText}
              </>
            ) : (
              confirmText
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
