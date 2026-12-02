// Pure types and helpers for the training-style setting, kept out of
// TrainingStyleSection.tsx on purpose. ⚡ Bolt: Settings lazy-loads that
// component, but the eager usePreferencesForm needs buildRecalculationSummary.
// While the helper lived in the component file, that one value import pulled
// the whole "lazy" section (plus alert-dialog and input) into the Settings
// route chunk, and Rolldown left TrainingStyleSection-*.js as an empty facade.
// Import from here, not from the component, in anything eager.

/** Maffetone's category question (audit M6); "" means "not answered". Values
 *  mirror MafCategory in shared/maf.ts. */
export type MafCategoryInput = "" | import("@shared/maf").MafCategory;
export type MafHrDataAvailableInput = "" | "yes" | "no";

export interface StyleAuditEntry {
  changedAtIso: string;
  fromStyleId: string;
  toStyleId: string;
  recalculations: string[];
}

const STYLE_LABELS: Record<string, string> = {
  balanced_default: "Balanced",
  maf_method: "MAF Method",
};

export function getStyleLabel(styleId: string): string {
  return STYLE_LABELS[styleId] ?? "Balanced";
}

export function buildRecalculationSummary(styleId: string): string[] {
  const summary = [
    "Coach recommendation prompt context switched to the selected style.",
    "Future plan generation uses the updated style constraints.",
    // The save's recompute request queues this refresh on the server (A1,
    // CODEBASE_ANALYSIS_2026-10-03); it runs only when AI coaching is allowed.
    "Saved Coach Insights refresh in the background for the new style.",
  ];
  if (styleId === "maf_method") {
    summary.push("MAF heart-rate ceiling recomputed and baseline test reminder scheduled.");
  }
  return summary;
}
